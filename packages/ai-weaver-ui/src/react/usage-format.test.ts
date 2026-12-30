import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  UnifiedUsageFacets,
  UnifiedUsageLedgerEntry,
  UnifiedUsageNativeMeta,
  UnifiedUsageQuery,
  UnifiedUsageRow,
  UnifiedUsageSummary,
} from "@hikoo-core/ai-law-contracts";
import { i18n } from "../i18n.js";
import { DataTable } from "./controls.js";
import { UsageBreakdownTable } from "./usage/UsageBreakdownTable.js";
import { UsageDashboard } from "./usage/UsageDashboard.js";
import { buildActiveFilterChips, buildUsageFilterOptions, UsageFilterBar } from "./usage/UsageFilterBar.js";
import { UsageKpiGrid } from "./usage/UsageKpiGrid.js";
import { buildUsageLedgerColumns, buildUsageLedgerQuery } from "./usage/UsageLedgerDrawer.js";
import { UsageTrendChart } from "./usage/UsageCharts.js";
import { shouldShowUsageNativeMetaStrip, UsageNativeMetaStrip, UsageStatusBanners } from "./usage/UsageStatusBanners.js";
import type { UsageDashboardActionContext } from "./usage/types.js";
import {
  fmtBudgetUsd,
  fmtCompactTokens,
  fmtDelta,
  fmtEquivUsd,
  fmtMs,
  fmtPercent,
  fmtProjectedBudgetUsd,
  fmtQuotaDeltaPercent,
  fmtTps,
  fmtUsd,
  formatQuotaWindowConsumption,
  formatRowQuotaConsumption,
  targetLabel,
} from "./usage/usage-format.js";
import {
  decodeWorkspaceFilterValue,
  encodeWorkspaceFilterValue,
  formatUsageRowDisplay,
  getLedgerSortOptions,
  getUsageChartViews,
  getUsageGroupByOptions,
  getUsagePerspectiveConfig,
  UNATTRIBUTED_SENTINEL,
} from "./usage/usage-options.js";

function makeRow(patch: Partial<UnifiedUsageRow> = {}): UnifiedUsageRow {
  return {
    key: "k1",
    label: "Label",
    gatewayId: "",
    model: "claude-sonnet-4-5",
    source: "account-pool",
    priceSource: "subscription",
    requests: 12,
    errors: 0,
    failoverSaves: 0,
    usageKnownRequests: 12,
    usageUnknownRequests: 0,
    unpricedRequests: 0,
    inputTokens: 1000,
    freshInputTokens: 600,
    cacheReadTokens: 300,
    cacheWriteTokens: 100,
    outputTokens: 500,
    visibleOutputTokens: 400,
    reasoningTokens: 100,
    totalTokens: 1500,
    estimatedCostUsd: null,
    cacheSavedUsd: null,
    cacheHitRate: 0.3,
    reasoningRatio: 0.2,
    ttftP50Ms: null,
    ttftP95Ms: null,
    durationP50Ms: null,
    durationP95Ms: null,
    avgTps: null,
    medianTps: null,
    errorBreakdown: { rateLimit: 0, server: 0, timeout: 0, network: 0, other: 0 },
    ...patch,
  };
}

describe("usage perspective configs", () => {
  it("enables equivalent API cost while hiding perf in account-pool perspective and locks source", () => {
    const cfg = getUsagePerspectiveConfig("account-pool");
    assert.equal(cfg.defaultSource, "account-pool");
    assert.equal(cfg.fixedSource, "account-pool");
    assert.equal(cfg.defaultGroupBy, "account");
    assert.equal(cfg.showCost, true);
    assert.equal(cfg.showPerf, false);
    assert.equal(cfg.showSourceSwitcher, false);
    assert.deepEqual(
      getUsageChartViews("account-pool").map((v) => v.value),
      ["tokens", "cost", "cache", "requests"],
    );
    assert.deepEqual(
      getLedgerSortOptions("account-pool").map((v) => v.value),
      ["ts", "totalTokens", "estimatedCostUsd"],
    );
  });

  it("exposes all four source modes in global and gateway-only with external-key in gateway", () => {
    const globalCfg = getUsagePerspectiveConfig("global");
    assert.equal(globalCfg.showSourceSwitcher, true);
    assert.equal(globalCfg.defaultGroupBy, "workspace");
    assert.equal(globalCfg.showCost, true);

    const gwCfg = getUsagePerspectiveConfig("gateway");
    assert.equal(gwCfg.fixedSource, "gateway");
    assert.equal(gwCfg.showSourceSwitcher, false);
    assert.equal(gwCfg.showPerf, true);
    assert.equal(gwCfg.showReliability, true);
    assert.ok(getUsageGroupByOptions("gateway").some((o) => o.value === "external-key"));
    assert.ok(getUsageChartViews("gateway").some((v) => v.value === "perf"));
  });
});

describe("usage workspace encoding and row formatting", () => {
  it("round-trips workspace id, workspace path, and unattributed sentinel", () => {
    const byId = encodeWorkspaceFilterValue({ workspaceId: "ws-alpha" });
    assert.equal(byId, "ws:ws-alpha");
    assert.deepEqual(decodeWorkspaceFilterValue(byId), { workspaceId: "ws-alpha" });

    const byPath = encodeWorkspaceFilterValue({ workspacePath: "/tmp/demo" });
    assert.equal(byPath, "path:/tmp/demo");
    assert.deepEqual(decodeWorkspaceFilterValue(byPath), { workspacePath: "/tmp/demo" });

    assert.equal(encodeWorkspaceFilterValue({}), UNATTRIBUTED_SENTINEL);
    assert.deepEqual(decodeWorkspaceFilterValue(UNATTRIBUTED_SENTINEL), { workspaceId: UNATTRIBUTED_SENTINEL });
  });

  it("formats account, external-key, target, and member rows cleanly", () => {
    const acc = formatUsageRowDisplay(
      makeRow({ accountId: "acc-1", accountLabel: "Pro Account" }),
      "account",
    );
    assert.equal(acc.primary, "Pro Account");
    assert.equal(acc.secondary, "acc-1");

    const extKey = formatUsageRowDisplay(
      makeRow({ externalKeyId: "ek-1", externalKeyName: "Cursor External" }),
      "external-key",
    );
    assert.equal(extKey.primary, "Cursor External");
    assert.equal(extKey.secondary, "ek-1");

    const tgt = formatUsageRowDisplay(makeRow({ targetId: "codex-cli" }), "target");
    assert.equal(tgt.primary, "Codex");
    assert.equal(targetLabel("qwen-code-cli"), "Qwen Code");

    const mem = formatUsageRowDisplay(
      makeRow({ workspaceId: "ws-1", workspaceName: "Hikoo", memberId: "m1", memberName: "Lead", identityId: "neko", identityName: "Neko" }),
      "member",
      { workspaceId: "ws-1" },
    );
    assert.equal(mem.primary, "Lead · Neko");
    assert.equal(mem.secondary, undefined);
  });
});

describe("buildUsageLedgerQuery", () => {
  it("maps account, external-key, source, and workspace slices accurately", () => {
    const accQuery = buildUsageLedgerQuery({
      row: makeRow({ accountId: "acc-pro" }),
      groupBy: "account",
      source: "account-pool",
      range: "7d",
      preset: "top-tokens",
      sortBy: "ts",
    });
    assert.equal(accQuery.accountId, "acc-pro");
    assert.equal(accQuery.sortBy, "totalTokens");
    assert.equal(accQuery.preset, "top-tokens");

    const ekQuery = buildUsageLedgerQuery({
      row: makeRow({ externalKeyId: "ek-9" }),
      groupBy: "external-key",
      source: "gateway",
      range: "30d",
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(ekQuery.externalKeyId, "ek-9");
    assert.equal(ekQuery.preset, undefined);

    const srcQuery = buildUsageLedgerQuery({
      row: makeRow({ source: "native" }),
      groupBy: "source",
      source: "all",
      range: "7d",
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(srcQuery.source, "native");

    const unattrWs = buildUsageLedgerQuery({
      row: makeRow({ workspaceId: undefined, workspacePath: undefined }),
      groupBy: "workspace",
      source: "all",
      range: "90d",
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(unattrWs.workspaceId, UNATTRIBUTED_SENTINEL);
  });

  it("M7: preserves groupId on provider drilldown under a model-group scope without narrowing provider/all scopes", () => {
    const ledgerFixture = [
      { gatewayId: "prov-a", groupId: "alpha", totalTokens: 10 },
      { gatewayId: "prov-a", groupId: "beta", totalTokens: 20 },
      { gatewayId: "prov-a", groupId: undefined, totalTokens: 30 },
    ];
    const sumMatched = (q: ReturnType<typeof buildUsageLedgerQuery>) =>
      ledgerFixture
        .filter((e) => {
          const gwOk = !q.gatewayId || e.gatewayId === q.gatewayId || e.groupId === q.gatewayId;
          const groupOk = q.groupId === undefined || (e.groupId ?? "") === q.groupId;
          return gwOk && groupOk;
        })
        .reduce((acc, e) => acc + e.totalTokens, 0);

    const groupScoped = buildUsageLedgerQuery({
      row: makeRow({ source: "gateway", gatewayId: "prov-a" }),
      groupBy: "provider",
      source: "gateway",
      range: "7d",
      scopedGatewayId: "alpha",
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(groupScoped.gatewayId, "prov-a");
    assert.equal(groupScoped.groupId, "alpha");
    assert.equal(sumMatched(groupScoped), 10);

    const explicitRowGroup = buildUsageLedgerQuery({
      row: makeRow({ source: "gateway", gatewayId: "prov-a", groupId: "alpha" }),
      groupBy: "provider",
      source: "gateway",
      range: "7d",
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(explicitRowGroup.gatewayId, "prov-a");
    assert.equal(explicitRowGroup.groupId, "alpha");
    assert.equal(sumMatched(explicitRowGroup), 10);

    const providerScoped = buildUsageLedgerQuery({
      row: makeRow({ source: "gateway", gatewayId: "prov-a" }),
      groupBy: "provider",
      source: "gateway",
      range: "7d",
      scopedGatewayId: "prov-a",
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(providerScoped.gatewayId, "prov-a");
    assert.equal(providerScoped.groupId, undefined);
    assert.equal(sumMatched(providerScoped), 60);

    const unscoped = buildUsageLedgerQuery({
      row: makeRow({ source: "gateway", gatewayId: "prov-a" }),
      groupBy: "provider",
      source: "gateway",
      range: "7d",
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(unscoped.gatewayId, "prov-a");
    assert.equal(unscoped.groupId, undefined);
    assert.equal(sumMatched(unscoped), 60);
  });
});

describe("usage formatting helpers", () => {
  it("formats compact tokens, usd, delta, ms, tps, and percent safely", () => {
    assert.equal(fmtCompactTokens(null), "—");
    assert.equal(fmtCompactTokens(1_500_000), "1.50M");
    assert.equal(fmtUsd(null, 0), "—");
    assert.equal(fmtUsd(0.0042), "$0.0042");
    assert.equal(fmtUsd(12.345, 2), "$12.35*");
    assert.equal(fmtEquivUsd(null, 0), "—");
    assert.ok(fmtEquivUsd(1.25).includes("$1.250"));
    assert.equal(fmtQuotaDeltaPercent(0.04), "<0.1%");
    assert.equal(fmtQuotaDeltaPercent(4.5), "4.5%");
    assert.equal(fmtQuotaDeltaPercent(12), "12%");
    assert.ok(
      formatRowQuotaConsumption({ fiveHourPercent: 6.5, sevenDayPercent: 2, attributionMode: "exact" })?.includes("6.5%"),
    );
    const prev = i18n.get();
    try {
      i18n.set("en");
      assert.equal(
        formatQuotaWindowConsumption({ windowKey: "5h", windowKind: "5h", consumedPercent: 20.5 }),
        "5h 20.5% used",
      );
      assert.equal(
        formatQuotaWindowConsumption({ windowKey: "7d-opus", windowKind: "7d", windowLabel: "7d-opus", consumedPercent: 5 }),
        "7d-opus 5% used",
      );
      assert.equal(
        formatRowQuotaConsumption({ fiveHourPercent: 14.5, sevenDayPercent: 3.2, attributionMode: "apportioned" }),
        "5h 14.5% used · 7d 3.2% used",
      );
    } finally {
      i18n.set(prev);
    }
    assert.equal(fmtPercent(0.426), "42.6%");
    assert.equal(fmtMs(1450), "1.45s");
    assert.equal(fmtTps(84.2), "84.2 tok/s");
    assert.deepEqual(fmtDelta(120, 100), { text: "+20.0%", dir: "up" });
    assert.deepEqual(fmtDelta(0.5, 0.4, "pp"), { text: "+10.0pp", dir: "up" });
  });
});

describe("shared usage UI perspective rendering", () => {
  it("disables an empty ledger filter and keeps available or selected filters editable", () => {
    const renderFilter = (facets: UnifiedUsageFacets | null, model = "") => renderToStaticMarkup(
      createElement(UsageFilterBar, {
        perspective: "global",
        fields: ["model"],
        facets,
        values: { workspace: "", member: "", identity: "", account: "", target: "", model },
        onChange: () => {},
        onClearAll: () => {},
        chips: [],
      }),
    );
    assert.match(renderFilter(null), /<button[^>]*\sdisabled=""/);
    assert.doesNotMatch(renderFilter(null, "previous-model"), /<button[^>]*\sdisabled=""/);
    assert.doesNotMatch(renderFilter({
      workspaces: [], members: [], identities: [], accounts: [], targets: [],
      models: ["available-model"], gateways: [], externalKeys: [],
    }), /<button[^>]*\sdisabled=""/);
  });

  it("renders equivalent API cost, subscription disclaimer, quota consumption strip, and row extra slot in account-pool perspective", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      const row = makeRow({
        accountId: "acc-sub-1",
        accountLabel: "Claude Max",
        billing: "subscription",
        priceSource: "default",
        estimatedCostUsd: 2.45,
        quotaConsumption: { fiveHourPercent: 8.5, sevenDayPercent: 1.5, attributionMode: "apportioned" },
      });
      const kpiHtml = renderToStaticMarkup(
        createElement(UsageKpiGrid, {
          perspective: "account-pool",
          totals: row,
          rows: [row],
          quotaConsumption: {
            windows: [
              {
                windowKey: "5h",
                windowKind: "5h",
                windowLabel: "5h",
                consumedPercent: 8.5,
                attributionMode: "apportioned",
              },
              {
                windowKey: "7d",
                windowKind: "7d",
                windowLabel: "7d",
                consumedPercent: 3,
                attributionMode: "exact",
              },
              {
                windowKey: "7d-opus",
                windowKind: "7d",
                windowLabel: "7d-opus",
                consumedPercent: 5,
                attributionMode: "exact",
              },
            ],
            hasApportioned: true,
          },
        }),
      );
      assert.ok(kpiHtml.includes('data-testid="usage-kpi-cost"'));
      assert.ok(kpiHtml.includes("sp-usage-kpis--4"));
      assert.ok(kpiHtml.includes("等效 API 费用"));
      assert.ok(kpiHtml.includes("约 $2.450"));
      assert.ok(kpiHtml.includes("不代表实际扣款"));
      assert.ok(kpiHtml.includes('data-testid="usage-quota-consumption"'));
      assert.ok(kpiHtml.includes("5h 消耗 8.5%"));
      assert.ok(kpiHtml.includes("共享池估算"));
      assert.ok(kpiHtml.includes("7d 消耗 3%"));
      assert.ok(kpiHtml.includes("7d-opus 消耗 5%"));
      assert.ok(!kpiHtml.includes("7d 消耗 8%"));
      assert.ok(kpiHtml.includes("独用实测"));

      const tableHtml = renderToStaticMarkup(
        createElement(UsageBreakdownTable, {
          perspective: "account-pool",
          groupBy: "account",
          onGroupByChange: () => {},
          rows: [row],
          totals: row,
          effectiveSource: "account-pool",
          sortKey: "totalTokens",
          sortDir: "desc",
          onSort: () => {},
          onSelectRow: () => {},
          renderRowExtra: (r) => createElement("span", { "data-quota-pill": r.accountId }, "5h 82%"),
        }),
      );
      assert.ok(tableHtml.includes('data-sort-key="estimatedCostUsd"'));
      assert.ok(tableHtml.includes('data-quota-pill="acc-sub-1"'));
      assert.ok(tableHtml.includes("Claude Max"));
      assert.ok(tableHtml.includes("约 $2.450"));
      assert.ok(tableHtml.includes("订阅折算"));
      assert.ok(tableHtml.includes("5h 消耗 8.5%"));
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("renders degraded notice when gatewayAvailable is false in global perspective and cost/perf in gateway", () => {
    const bannerHtml = renderToStaticMarkup(
      createElement(UsageStatusBanners, {
        perspective: "global",
        validCustom: true,
        error: null,
        showDegradedNotice: true,
        budgetStatus: null,
        hasLegacyBuckets: false,
      }),
    );
    assert.ok(bannerHtml.includes("sp-notice"));

    const gwRow = makeRow({
      source: "gateway",
      priceSource: "default",
      estimatedCostUsd: 3.45,
      ttftP50Ms: 320,
      avgTps: 65,
    });
    const gwKpiHtml = renderToStaticMarkup(
      createElement(UsageKpiGrid, {
        perspective: "gateway",
        totals: gwRow,
        rows: [gwRow],
      }),
    );
    assert.ok(gwKpiHtml.includes('data-testid="usage-kpi-cost"'));
    assert.ok(gwKpiHtml.includes("sp-usage-kpis--6"));
    assert.ok(gwKpiHtml.includes("320ms"));
  });

  it("U14: preserves initialFilters.memberId in global perspective, scopes member options by workspace, and carries memberId into drilldown", async () => {
    const cfg = getUsagePerspectiveConfig("global");
    assert.ok(cfg.filterFields.includes("member"));
    assert.ok(!getUsagePerspectiveConfig("account-pool").filterFields.includes("member"));
    assert.ok(!getUsagePerspectiveConfig("gateway").filterFields.includes("member"));

    const facets: UnifiedUsageFacets = {
      workspaces: [
        { workspaceId: "demo", workspaceName: "Demo Team" },
        { workspaceId: "other", workspaceName: "Other Team" },
      ],
      members: [
        { workspaceId: "demo", memberId: "lead", memberName: "Lead Cat" },
        { workspaceId: "demo", memberId: "dev", memberName: "Dev Cat" },
        { workspaceId: "other", memberId: "guest", memberName: "Guest Cat" },
      ],
      identities: [],
      accounts: [],
      targets: ["codex-cli"],
      models: ["gpt-5"],
      gateways: [],
      externalKeys: [],
    };

    const scopedOpts = buildUsageFilterOptions(facets, {
      workspace: "ws:demo",
      member: "lead",
      identity: "",
      account: "",
      target: "",
      model: "",
    });
    assert.deepEqual(
      scopedOpts.members.map((o) => o.value),
      ["", "lead", "dev"],
    );

    const cleared: string[] = [];
    const chips = buildActiveFilterChips(
      facets,
      { workspace: "ws:demo", member: "lead", identity: "", account: "", target: "", model: "" },
      (field) => cleared.push(field),
    );
    const memberChip = chips.find((c) => c.key === "member");
    assert.ok(memberChip);
    assert.ok(memberChip.label.includes("Lead Cat"));
    memberChip.onClear();
    assert.deepEqual(cleared, ["member"]);

    const filterHtml = renderToStaticMarkup(
      createElement(UsageFilterBar, {
        perspective: "global",
        facets,
        values: { workspace: "ws:demo", member: "lead", identity: "", account: "", target: "", model: "" },
        onChange: () => {},
        onClearAll: () => {},
        chips,
      }),
    );
    assert.ok(filterHtml.includes("Lead Cat"));

    let capturedCtx: UsageDashboardActionContext<UnifiedUsageSummary> | null = null;
    const summaryQueries: UnifiedUsageQuery[] = [];
    const emptySummary: UnifiedUsageSummary = {
      range: "90d",
      groupBy: "target",
      source: "all",
      fromDate: "2026-01-01",
      toDate: "2026-03-31",
      gatewayAvailable: true,
      totals: makeRow(),
      previousTotals: makeRow(),
      rows: [],
      series: [],
      heatmap: [],
    };
    renderToStaticMarkup(
      createElement(UsageDashboard, {
        perspective: "global",
        initialGroupBy: "target",
        initialFilters: { workspaceId: "demo", memberId: "lead" },
        dataSource: {
          fetchSummary: async (q) => {
            summaryQueries.push(q);
            return emptySummary;
          },
          fetchLedger: async () => ({ totalMatched: 0, entries: [], series: [], gatewayAvailable: true }),
        },
        headerActions: (ctx) => {
          capturedCtx = ctx;
          return null;
        },
      }),
    );
    assert.ok(capturedCtx);
    const ctx = capturedCtx as UsageDashboardActionContext<UnifiedUsageSummary>;
    assert.equal(ctx.query.workspaceId, "demo");
    assert.equal(ctx.query.memberId, "lead");
    await ctx.reload(false);
    assert.equal(summaryQueries.length, 1);
    assert.equal(summaryQueries[0].workspaceId, "demo");
    assert.equal(summaryQueries[0].memberId, "lead");

    const drillQuery = buildUsageLedgerQuery({
      row: makeRow({ targetId: "codex-cli" }),
      groupBy: "target",
      source: "all",
      range: "90d",
      filters: { workspaceId: "demo", memberId: "lead" },
      preset: "all",
      sortBy: "ts",
    });
    assert.equal(drillQuery.workspaceId, "demo");
    assert.equal(drillQuery.memberId, "lead");
    assert.equal(drillQuery.targetId, "codex-cli");
  });

  it("U15: calls refreshNative on manual reload in global perspective even when source is gateway, but skips in gateway perspective", async () => {
    let globalRefreshes = 0;
    let globalCtx: UsageDashboardActionContext<UnifiedUsageSummary> | null = null;
    const baseSummary: UnifiedUsageSummary = {
      range: "7d",
      groupBy: "workspace",
      source: "gateway",
      fromDate: "2026-03-25",
      toDate: "2026-03-31",
      gatewayAvailable: false,
      totals: makeRow(),
      previousTotals: makeRow(),
      rows: [],
      series: [],
      heatmap: [],
    };
    renderToStaticMarkup(
      createElement(UsageDashboard, {
        perspective: "global",
        initialSource: "gateway",
        dataSource: {
          fetchSummary: async () => baseSummary,
          fetchLedger: async () => ({ totalMatched: 0, entries: [], series: [], gatewayAvailable: false }),
          refreshNative: async () => {
            globalRefreshes += 1;
          },
        },
        headerActions: (ctx) => {
          globalCtx = ctx;
          return null;
        },
      }),
    );
    assert.ok(globalCtx);
    await (globalCtx as UsageDashboardActionContext<UnifiedUsageSummary>).reload(true);
    assert.equal(globalRefreshes, 1);

    let gwRefreshes = 0;
    let gwCtx: UsageDashboardActionContext<UnifiedUsageSummary> | null = null;
    renderToStaticMarkup(
      createElement(UsageDashboard, {
        perspective: "gateway",
        dataSource: {
          fetchSummary: async () => baseSummary,
          fetchLedger: async () => ({ totalMatched: 0, entries: [], series: [], gatewayAvailable: true }),
          refreshNative: async () => {
            gwRefreshes += 1;
          },
        },
        headerActions: (ctx) => {
          gwCtx = ctx;
          return null;
        },
      }),
    );
    assert.ok(gwCtx);
    await (gwCtx as UsageDashboardActionContext<UnifiedUsageSummary>).reload(true);
    assert.equal(gwRefreshes, 0);
  });

  it("M3: hides local-log cache strip in account-pool perspective while keeping it for global native/all", () => {
    const meta: UnifiedUsageNativeMeta = {
      filesScanned: 0,
      cacheHit: true,
      scanDurationMs: 0,
      dedupedNativeCount: 0,
      targets: { "claude-code-cli": { files: 3, records: 7 } },
    };
    assert.equal(shouldShowUsageNativeMetaStrip("account-pool", "account-pool", meta), false);
    assert.equal(shouldShowUsageNativeMetaStrip("gateway", "gateway", meta), false);
    assert.equal(shouldShowUsageNativeMetaStrip("global", "gateway", meta), false);
    assert.equal(shouldShowUsageNativeMetaStrip("global", "all", meta), true);
    assert.equal(shouldShowUsageNativeMetaStrip("global", "native", meta), true);
    assert.equal(shouldShowUsageNativeMetaStrip("global", "all", undefined), false);
  });

  it("M4: renders unpriced label only once in UsageBreakdownTable and uses non-wrapping ellipsis cells in UsageLedgerDrawer", () => {
    const prevLocale = i18n.get();
    try {
      const unpricedWithTokens = makeRow({
        key: "m-unpriced",
        source: "native",
        priceSource: "unpriced",
        estimatedCostUsd: null,
        unpricedRequests: 7,
      });
      const unpricedZero = makeRow({
        key: "m-zero",
        source: "native",
        priceSource: "unpriced",
        estimatedCostUsd: null,
        unpricedRequests: 0,
        totalTokens: 0,
      });
      const subRow = makeRow({
        key: "m-sub",
        source: "account-pool",
        billing: "subscription",
        priceSource: "default",
        estimatedCostUsd: 0.75,
        unpricedRequests: 0,
      });
      const pricedRow = makeRow({
        key: "m-priced",
        source: "gateway",
        priceSource: "default",
        estimatedCostUsd: 1.25,
        unpricedRequests: 0,
      });

      const renderTable = (rows: UnifiedUsageRow[]) =>
        renderToStaticMarkup(
          createElement(UsageBreakdownTable, {
            perspective: "global",
            groupBy: "model",
            onGroupByChange: () => {},
            rows,
            totals: rows[0],
            effectiveSource: "all",
            sortKey: "totalTokens",
            sortDir: "desc",
            onSort: () => {},
            onSelectRow: () => {},
          }),
        );

      i18n.set("zh-CN");
      const zhUnpriced = renderTable([unpricedWithTokens]);
      assert.equal(zhUnpriced.match(/未定价/g)?.length, 1);
      assert.ok(zhUnpriced.includes("—"));
      const zhZero = renderTable([unpricedZero]);
      assert.equal(zhZero.match(/未定价/g)?.length, 1);
      const zhSub = renderTable([subRow]);
      assert.ok(zhSub.includes("约 $0.750") && zhSub.includes("订阅折算"));
      assert.equal(zhSub.match(/未定价/g)?.length ?? 0, 0);
      const zhPriced = renderTable([pricedRow]);
      assert.ok(zhPriced.includes("约 $1.250") && zhPriced.includes("参考价"));

      i18n.set("en");
      const enUnpriced = renderTable([unpricedWithTokens]);
      assert.equal(enUnpriced.match(/Unpriced/g)?.length, 1);
      assert.ok(!enUnpriced.includes("Unpriced Unpriced"));

      i18n.set("zh-CN");
      const entries: UnifiedUsageLedgerEntry[] = [
        {
          id: "e-unattr",
          ts: "2026-04-01T10:00:00.000Z",
          source: "native",
          nativeOrigin: "offline",
          model: "claude-sonnet-4-5-20250929",
          targetId: "claude-code-cli",
          freshInputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          visibleOutputTokens: 50,
          reasoningTokens: 0,
          totalTokens: 150,
          estimatedCostUsd: null,
          priceSource: "unpriced",
          unpricedRequests: 1,
          error: false,
        },
        {
          id: "e-long",
          ts: "2026-04-01T10:05:00.000Z",
          source: "gateway",
          gatewayId: "gw-1",
          model: "gpt-5.3-codex",
          workspaceName: "ExtremelyLongWorkspaceNameWithoutBreaksForEllipsisCheck",
          memberName: "LeadCat",
          freshInputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          visibleOutputTokens: 80,
          reasoningTokens: 0,
          totalTokens: 280,
          estimatedCostUsd: 0.02,
          priceSource: "default",
          unpricedRequests: 0,
          error: false,
        },
        {
          id: "e-sec",
          ts: "2026-04-01T10:10:00.000Z",
          source: "account-pool",
          nativeOrigin: "runtime",
          model: "claude-sonnet-4-6",
          secretaryId: "neko-secretary",
          workspacePath: "/tmp/secretary-cwd",
          identityName: "Claude Sonnet",
          freshInputTokens: 100,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          visibleOutputTokens: 50,
          reasoningTokens: 0,
          totalTokens: 150,
          estimatedCostUsd: 0.01,
          priceSource: "default",
          unpricedRequests: 0,
          error: false,
        },
      ];
      const drawerTableHtml = renderToStaticMarkup(
        createElement(DataTable<UnifiedUsageLedgerEntry>, {
          columns: buildUsageLedgerColumns({ showCost: true, showPerf: true }),
          rows: entries,
          rowKey: (e) => e.id,
        }),
      );
      assert.ok(drawerTableHtml.includes('class="sp-usage-attr-cell"'));
      assert.ok(drawerTableHtml.includes('class="mono sp-usage-model-cell"'));
      assert.ok(!drawerTableHtml.includes('class="wrap"'));
      assert.ok(!drawerTableHtml.includes('class="mono wrap"'));
      assert.ok(drawerTableHtml.includes('title="未归因"'));
      assert.ok(drawerTableHtml.includes('title="ExtremelyLongWorkspaceNameWithoutBreaksForEllipsisCheck"'));
      assert.ok(drawerTableHtml.includes('title="秘书私聊 · neko-secretary"'));
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("Wave C1 Issue #10: suppresses 0->0 delta, hides 0/1/1 & hover hint on empty chart, and folds native scan diagnostics", () => {
    const prevLocale = i18n.get();
    try {
      i18n.set("zh-CN");
      assert.equal(fmtDelta(0, 0), null, "0->0 delta must return null instead of 0%");
      assert.deepEqual(fmtDelta(10, 0), { text: "新增", dir: "up" }, "prev=0 with positive cur returns 新增");
      assert.deepEqual(fmtDelta(120, 100), { text: "+20.0%", dir: "up" });

      const zeroPoint = {
        key: "2026-12-20",
        label: "12-20",
        requests: 0,
        errors: 0,
        freshInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        visibleOutputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0 as number | null,
        cacheHitRate: null,
        ttftP50Ms: null,
        avgTps: null,
      };
      const emptyChartHtml = renderToStaticMarkup(
        createElement(UsageTrendChart, { series: [zeroPoint], view: "requests" }),
      );
      assert.ok(emptyChartHtml.includes("sp-usage-chart-empty"), "empty chart must render quiet empty placeholder");
      assert.ok(!emptyChartHtml.includes("悬停柱子查看"), "empty chart must hide hover hint");
      assert.ok(!emptyChartHtml.includes("<svg"), "empty chart must not render misleading 0/1/1 axis SVG");
      assert.ok(emptyChartHtml.includes("发起对话或放大上方时间范围"), "true empty chart keeps range guide");

      const unpricedPoint = { ...zeroPoint, requests: 11748, freshInputTokens: 1000, visibleOutputTokens: 500, totalTokens: 1500, estimatedCostUsd: null };
      const allUnpricedTotals = { requests: 11748, unpricedRequests: 11748, estimatedCostUsd: null };
      const unpricedZhHtml = renderToStaticMarkup(
        createElement(UsageTrendChart, { series: [unpricedPoint], totals: allUnpricedTotals, view: "cost" }),
      );
      assert.ok(unpricedZhHtml.includes("当前区间请求均未匹配参考单价，暂无费用趋势"));
      assert.ok(!unpricedZhHtml.includes("发起对话或放大上方时间范围"));

      const freeZeroHtml = renderToStaticMarkup(
        createElement(UsageTrendChart, {
          series: [{ ...zeroPoint, requests: 1, freshInputTokens: 500, visibleOutputTokens: 300, totalTokens: 800, estimatedCostUsd: 0 }],
          totals: { requests: 1, unpricedRequests: 0, estimatedCostUsd: 0 },
          view: "cost",
        }),
      );
      assert.ok(!freeZeroHtml.includes("均未匹配参考单价"), "free $0 model must not show unpriced empty state");

      const unknownUsageHtml = renderToStaticMarkup(
        createElement(UsageTrendChart, {
          series: [{ ...zeroPoint, requests: 1, errors: 1, estimatedCostUsd: null }],
          totals: { requests: 1, unpricedRequests: 0, estimatedCostUsd: null },
          view: "cost",
        }),
      );
      assert.ok(!unknownUsageHtml.includes("均未匹配参考单价"), "unknown-usage 503 request must not show unpriced empty state");

      const kpiAllUnpricedHtml = renderToStaticMarkup(
        createElement(UsageKpiGrid, {
          perspective: "global",
          totals: makeRow({ requests: 11748, unpricedRequests: 11748, estimatedCostUsd: null, priceSource: "unpriced" }),
          previousTotals: null,
          rows: [],
          facets: null,
          gatewayAvailable: true,
        }),
      );
      assert.ok(kpiAllUnpricedHtml.includes("11,748 次请求均未匹配参考单价"));
      assert.ok(!kpiAllUnpricedHtml.includes("另有"));

      i18n.set("en");
      const unpricedEnHtml = renderToStaticMarkup(
        createElement(UsageTrendChart, { series: [unpricedPoint], totals: allUnpricedTotals, view: "cost" }),
      );
      assert.ok(unpricedEnHtml.includes("No priced requests in this range yet"));
      assert.ok(!unpricedEnHtml.includes("Start a chat or widen"));
      i18n.set("zh-CN");

      const nativeHtml = renderToStaticMarkup(
        createElement(UsageNativeMetaStrip, {
          effectiveSource: "all",
          nativeMeta: {
            filesScanned: 0,
            cacheHit: true,
            scanDurationMs: 12,
            dedupedNativeCount: 0,
            targets: { claude: { files: 4, records: 20 } },
          },
        }),
      );
      assert.ok(nativeHtml.includes('class="sp-usage-native-details"'), "native scan diagnostics must be collapsed inside <details>");
      assert.ok(!nativeHtml.includes("<details open"), "native scan details must be closed by default");
      assert.match(nativeHtml, /<summary\b[^>]*>.*本地日志索引详情.*<\/summary>/);
    } finally {
      i18n.set(prevLocale);
    }
  });

  it("F21-06: never formats pure unknown/incomplete budget or projection as definite $0.00 while preserving known subtotals", () => {
    const prevLocale = i18n.get();
    try {
      // Positive: paid stream missing usage without pricing -> todayUsd=0, unpricedRequests=0, known=false
      i18n.set("zh-CN");
      const unknownZh = fmtBudgetUsd(0, 0, false);
      assert.doesNotMatch(unknownZh, /\$0\.00/);
      assert.match(unknownZh, /未完整计费/);
      assert.equal(fmtProjectedBudgetUsd(0, 0, false), null);
      const bannerZh = renderToStaticMarkup(
        createElement(UsageStatusBanners, {
          perspective: "gateway", validCustom: true, error: null, showDegradedNotice: false, hasLegacyBuckets: false,
          budgetStatus: {
            config: { specVersion: "1" }, todayUsd: 0, todayTokens: 100, monthUsd: 0, monthTokens: 100,
            dailyBurnUsd: 0, dailyBurnTokens: 100, todayUnpricedRequests: 0, monthUnpricedRequests: 0,
            todayUsdKnown: false, monthUsdKnown: false, projectedMonthUsd: 0, projectedMonthTokens: 3000,
            dailyUsdRatio: null, monthlyUsdRatio: null, dailyTokensRatio: 0.9, monthlyTokensRatio: null, alertLevel: "warn",
          },
        }),
      );
      assert.match(bannerZh, /月末暂无法预测/);
      assert.doesNotMatch(bannerZh, /\$0\.00|预测月底\s*暂无法估算/);

      i18n.set("en");
      const unknownEn = fmtBudgetUsd(0, 0, false);
      assert.doesNotMatch(unknownEn, /\$0\.00/);
      assert.doesNotMatch(unknownEn, /[\u4e00-\u9fff]/);
      assert.equal(fmtProjectedBudgetUsd(0, 0, false), null);

      // Boundary 1: mixed known subtotal + incomplete request keeps priced subtotal and marks projection
      i18n.set("zh-CN");
      assert.match(fmtBudgetUsd(1.5, 0, false), /\$1\.500.*未完整计费/);
      assert.equal(fmtProjectedBudgetUsd(6, 0, false), "$6.000*");

      // Boundary 2: truly known zero (e.g. subscription / failed / empty) still renders $0.00
      assert.equal(fmtBudgetUsd(0, 0, true), "$0.00");
      assert.equal(fmtProjectedBudgetUsd(0, 0, true), "$0.00");

      // Singular vs plural unpriced KPI copy in EN and ZH
      const renderCostKpi = (requests: number, unpricedRequests: number) =>
        renderToStaticMarkup(
          createElement(UsageKpiGrid, {
            perspective: "gateway",
            totals: makeRow({ requests, unpricedRequests, estimatedCostUsd: null, priceSource: "unpriced" }),
            rows: [],
          }),
        );
      i18n.set("en");
      assert.match(renderCostKpi(1, 1), /1 unpriced request</);
      assert.match(renderCostKpi(3, 1), /1 unpriced request</);
      assert.match(renderCostKpi(2, 2), /2 unpriced requests</);
      i18n.set("zh-CN");
      assert.match(renderCostKpi(1, 1), /1 次请求未匹配参考单价/);
      assert.match(renderCostKpi(3, 1), /另有 1 次请求未匹配参考单价/);
      assert.match(renderCostKpi(2, 2), /2 次请求均未匹配参考单价/);
    } finally {
      i18n.set(prevLocale);
    }
  });
});
