import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../i18n.js";
import { formatUsageAccountLabel } from "../account-display.js";
import { useUiLocale } from "../bridge.js";
import { Button, DataTable, EmptyState, Notice, StatusBadge, type DataTableColumn } from "../controls.js";
import { formatVortexError } from "../errors.js";
import { PaperSegmented } from "../sliding-indicator.js";
import { LightDialog } from "../surfaces.js";
import type {
  UnifiedUsageFilters,
  UnifiedUsageLedgerEntry,
  UnifiedUsageLedgerQuery,
  UnifiedUsageLedgerResult,
  UnifiedUsageLedgerSortBy,
  UnifiedUsageRange,
  UnifiedUsageRow,
  UnifiedUsageSourceFilter,
  UsageDimensionGroupBy,
  UsagePerspective,
} from "./types.js";
import { UsageTrendChart } from "./UsageCharts.js";
import {
  errorKindLabel,
  fmtCompactTokens,
  fmtCount,
  fmtEquivUsd,
  fmtMs,
  fmtPercent,
  fmtTps,
  sourceTagLabel,
  targetLabel,
} from "./usage-format.js";
import {
  formatUsageRowDisplay,
  getLedgerSortOptions,
  getUsagePerspectiveConfig,
} from "./usage-options.js";
import { buildUsageLedgerQuery, type UsageLedgerPreset } from "./usage-ledger-query.js";

export { buildUsageLedgerQuery, type UsageLedgerPreset };

export function buildUsageLedgerColumns(cfg: {
  showCost: boolean;
  showPerf: boolean;
}): readonly DataTableColumn<UnifiedUsageLedgerEntry>[] {
  const cols: DataTableColumn<UnifiedUsageLedgerEntry>[] = [
    {
      key: "ts",
      header: tr("shared.usage.drill.col.time", "时间"),
      cellClassName: "mono",
      render: (e) => {
        const d = new Date(e.ts);
        return Number.isNaN(d.getTime())
          ? e.ts
          : `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
      },
    },
    {
      key: "model",
      header: tr("shared.usage.drill.col.modelSrc", "模型 / 来源"),
      className: "sp-usage-model-col",
      cellClassName: "mono sp-usage-model-cell",
      render: (e) => {
        const srcLabel =
          e.source === "account-pool"
            ? tr("shared.usage.drill.srcAccountPool", "账号池")
            : e.source === "native"
              ? e.nativeOrigin === "runtime"
                ? tr("shared.usage.drill.srcRuntime", "运行时")
                : e.nativeOrigin === "offline"
                  ? tr("shared.usage.drill.srcOffline", "本地日志")
                  : sourceTagLabel("native")
              : e.gatewayId ?? tr("shared.usage.drill.srcGateway", "网关");
        const srcMeta = `${srcLabel}${e.targetId ? ` · ${targetLabel(e.targetId)}` : ""}`;
        return (
          <span className="sp-usage-dim-cell sp-usage-model-line">
            <span title={e.model}>{e.model}</span>
            <span className="sp-meta" title={srcMeta}>{srcMeta}</span>
          </span>
        );
      },
    },
    {
      key: "attribution",
      header: tr("shared.usage.drill.col.attribution", "归因"),
      className: "sp-usage-attr-col",
      cellClassName: "sp-usage-attr-cell",
      render: (e) => {
        const secretaryLabel = e.secretaryId
          ? tr("shared.usage.drill.secretaryAttr", "秘书私聊 · {id}", { id: e.secretaryId })
          : "";
        const ws = e.workspaceName || e.workspaceId || secretaryLabel || e.workspacePath || "";
        const account = formatUsageAccountLabel(e.accountId, e.accountLabel);
        const member = e.memberName || e.memberId || "";
        const identity = e.identityName || e.identityId || "";
        const actor = member && identity && member !== identity ? `${member} · ${identity}` : member || identity;
        const primaryLine = ws || account;
        const secondaryParts = [
          ws && account ? account : "",
          actor,
          !e.workspaceName && !e.workspaceId && secretaryLabel && e.workspacePath ? e.workspacePath : "",
        ].filter(Boolean);
        const secondaryLine = secondaryParts.join(" · ");
        if (!primaryLine && !secondaryLine) {
          const unattributed = tr("shared.usage.unattributed", "未归因");
          return (
            <span className="sp-usage-dim-cell sp-usage-attr-line">
              <span className="sp-meta" title={unattributed}>
                {unattributed}
              </span>
            </span>
          );
        }
        return (
          <span className="sp-usage-dim-cell sp-usage-attr-line">
            {primaryLine && <span title={primaryLine}>{primaryLine}</span>}
            {secondaryLine && (
              <span className={primaryLine ? "sp-meta" : undefined} title={secondaryLine}>
                {secondaryLine}
              </span>
            )}
          </span>
        );
      },
    },
    {
      key: "tokens",
      header: tr("shared.usage.drill.col.tokens", "Token 拆解"),
      cellClassName: "mono",
      render: (e) => (
        <span className="sp-usage-dim-cell">
          <strong>{fmtCompactTokens(e.totalTokens)}</strong>
          <span className="sp-meta">
            {tr("shared.usage.drill.tokDetail", "新{f} · 缓{cr} · 出{o}{r}", {
              f: fmtCompactTokens(e.freshInputTokens),
              cr: fmtCompactTokens(e.cacheReadTokens),
              o: fmtCompactTokens(e.visibleOutputTokens),
              r: e.reasoningTokens > 0 ? tr("shared.usage.drill.tokReason", " · 推{r}", { r: fmtCompactTokens(e.reasoningTokens) }) : "",
            })}
          </span>
        </span>
      ),
    },
  ];

  if (cfg.showCost) {
    cols.push({
      key: "cost",
      header: tr("shared.usage.drill.col.cost", "等效费用"),
      cellClassName: "mono",
      render: (e) => {
        const isSub = e.billing === "subscription" || e.source === "account-pool";
        const amount = e.estimatedCostUsd == null ? "—" : fmtEquivUsd(e.estimatedCostUsd);
        if (!isSub) return amount;
        return (
          <span
            className="sp-usage-cost-cell"
            title={tr("shared.usage.priceSrc.subTooltip", "按 API 参考价折算，不代表实际扣款")}
          >
            <span>{amount}</span>
            <span className="sp-meta">{tr("shared.usage.priceSrc.sub", "订阅折算")}</span>
          </span>
        );
      },
    });
  }

  if (cfg.showPerf) {
    cols.push({
      key: "perf",
      header: tr("shared.usage.drill.col.perf", "延迟 / 吞吐"),
      cellClassName: "mono",
      render: (e) =>
        e.ttftMs == null && e.durationMs == null ? (
          <span className="sp-meta">{tr("shared.usage.drill.noStream", "非流式")}</span>
        ) : (
          <span className="sp-usage-dim-cell">
            <span>{`${fmtMs(e.ttftMs)} / ${fmtMs(e.durationMs)}`}</span>
            <span className="sp-meta">{fmtTps(e.tps)}</span>
          </span>
        ),
    });
  }

  cols.push({
    key: "status",
    header: tr("shared.usage.drill.col.status", "状态"),
    render: (e) => (
      <div className="sp-usage-status-stack">
        <StatusBadge tone={e.error ? "error" : "ok"} plain>
          {e.error
            ? `${e.httpStatus ?? ""} ${errorKindLabel(e.errorKind)}`.trim()
            : e.httpStatus
              ? String(e.httpStatus)
              : tr("shared.usage.drill.okStatus", "完成")}
        </StatusBadge>
        {e.failoverSaved && (
          <StatusBadge tone="working" plain>
            {tr("shared.usage.drill.failoverBadge", "切路成功")}
          </StatusBadge>
        )}
      </div>
    ),
  });

  return cols;
}

export interface UsageLedgerDrawerProps {
  open: boolean;
  perspective: UsagePerspective;
  row: UnifiedUsageRow | null;
  groupBy: UsageDimensionGroupBy;
  source: UnifiedUsageSourceFilter;
  range: UnifiedUsageRange;
  fromDate?: string;
  toDate?: string;
  scopedGatewayId?: string;
  filters?: UnifiedUsageFilters;
  filterChips?: readonly string[];
  fetchLedger: (query: UnifiedUsageLedgerQuery) => Promise<UnifiedUsageLedgerResult>;
  onClose: () => void;
}

export function UsageLedgerDrawer({
  open,
  perspective,
  row,
  groupBy,
  source,
  range,
  fromDate,
  toDate,
  scopedGatewayId,
  filters,
  filterChips = [],
  fetchLedger,
  onClose,
}: UsageLedgerDrawerProps) {
  const locale = useUiLocale();
  const cfg = getUsagePerspectiveConfig(perspective);
  const [preset, setPreset] = useState<UsageLedgerPreset>("all");
  const [sortBy, setSortBy] = useState<UnifiedUsageLedgerSortBy>("ts");
  const [result, setResult] = useState<UnifiedUsageLedgerResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isLedgerLoading = loading || (open && Boolean(row) && !result && !error);
  const reqSeqRef = useRef(0);

  const presetOptions = useMemo<ReadonlyArray<{ value: UsageLedgerPreset; label: string }>>(() => {
    const items: Array<{ value: UsageLedgerPreset; label: string }> = [
      { value: "all", label: tr("shared.usage.drill.preset.all", "全部明细") },
      { value: "top-tokens", label: tr("shared.usage.drill.preset.topTokens", "高消耗") },
    ];
    if (cfg.showPerf) {
      items.push({ value: "slow-ttft", label: tr("shared.usage.drill.preset.slowTtft", "慢首字") });
    }
    if (cfg.showReliability) {
      items.push({ value: "errors-failover", label: tr("shared.usage.drill.preset.errors", "错误 / 切路") });
    }
    return items;
  }, [cfg.showPerf, cfg.showReliability, locale]);

  const ledgerSortOptions = useMemo(() => getLedgerSortOptions(perspective), [locale, perspective]);

  useEffect(() => {
    if (open) {
      setPreset("all");
      setSortBy("ts");
      setResult(null);
      setError(null);
    }
  }, [open, row?.key, perspective]);

  const loadLedger = useCallback(async () => {
    if (!open || !row) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    const query = buildUsageLedgerQuery({
      row,
      groupBy,
      source,
      range,
      fromDate,
      toDate,
      scopedGatewayId,
      filters,
      preset,
      sortBy,
    });
    try {
      const res = await fetchLedger(query);
      if (seq === reqSeqRef.current) setResult(res);
    } catch (err) {
      if (seq === reqSeqRef.current) {
        setResult(null);
        setError(formatVortexError(err));
      }
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [fetchLedger, filters, fromDate, groupBy, open, preset, range, row, scopedGatewayId, sortBy, source, toDate]);

  useEffect(() => {
    void loadLedger();
    return () => {
      reqSeqRef.current += 1;
    };
  }, [loadLedger]);

  const columns = useMemo(
    () => buildUsageLedgerColumns({ showCost: cfg.showCost, showPerf: cfg.showPerf }),
    [cfg.showCost, cfg.showPerf, locale],
  );

  const rowDisplay = row ? formatUsageRowDisplay(row, groupBy, filters) : null;

  return (
    <LightDialog
      open={open && Boolean(row)}
      onClose={onClose}
      size="lg"
      eyebrow={tr("shared.usage.drill.eyebrow", "明细下钻")}
      title={rowDisplay ? rowDisplay.primary : tr("shared.usage.drill.titleFallback", "请求与回合明细")}
      footer={
        <Button size="small" onClick={onClose}>
          {tr("shared.usage.drill.close", "关闭")}
        </Button>
      }
    >
      <div className="sp-usage-drilldown" data-testid="usage-drilldown-drawer">
        {filterChips.length > 0 && (
          <div className="sp-usage-drill-filters" aria-label={tr("shared.usage.drill.activeFilters", "当前筛选")}>
            <span className="sp-meta">{tr("shared.usage.drill.activeFilters", "当前筛选")}:</span>
            {filterChips.map((chip) => (
              <span key={chip} className="sp-usage-filter-chip is-readonly">
                {chip}
              </span>
            ))}
          </div>
        )}

        {row && (
          <div className="sp-usage-drill-kpis">
            <div>
              <span className="sp-meta">{tr("shared.usage.table.th.totalTokens", "总 Token")}</span>
              <strong className="sp-mono">{fmtCompactTokens(row.totalTokens)}</strong>
            </div>
            {cfg.showCost && (
              <div
                title={
                  row.billing === "subscription" || row.source === "account-pool" || row.priceSource === "subscription"
                    ? tr("shared.usage.priceSrc.subTooltip", "按 API 参考价折算，不代表实际扣款")
                    : undefined
                }
              >
                <span className="sp-meta">{tr("shared.usage.table.th.estCost", "等效 API 费用")}</span>
                <strong className="sp-mono">
                  {row.estimatedCostUsd == null
                    ? "—"
                    : fmtEquivUsd(row.estimatedCostUsd, row.unpricedRequests)}
                </strong>
                {(row.billing === "subscription" ||
                  row.source === "account-pool" ||
                  row.priceSource === "subscription") && (
                  <span className="sp-meta">{tr("shared.usage.priceSrc.sub", "订阅折算")}</span>
                )}
              </div>
            )}
            <div>
              <span className="sp-meta">{tr("shared.usage.chart.cache", "缓存命中")}</span>
              <strong className="sp-mono">{fmtPercent(row.cacheHitRate)}</strong>
            </div>
            {cfg.showPerf ? (
              <div>
                <span className="sp-meta">P50 TTFT / TPS</span>
                <strong className="sp-mono">{`${fmtMs(row.ttftP50Ms)} · ${fmtTps(row.avgTps)}`}</strong>
              </div>
            ) : (
              <div>
                <span className="sp-meta">{tr("shared.usage.table.th.requests", "请求/回合")}</span>
                <strong className="sp-mono">{fmtCount(row.requests)}</strong>
              </div>
            )}
          </div>
        )}

        {result && result.series.length > 0 && (
          <UsageTrendChart
            series={result.series}
            view="tokens"
            compact
            title={tr("shared.usage.drill.subTrendTitle", "该切片 Token 趋势")}
          />
        )}

        <div className="sp-usage-drill-toolbar">
          <PaperSegmented
            role="group"
            size="small"
            overflow="wrap"
            ariaLabel={tr("shared.usage.drill.presetAria", "明细快捷筛选")}
            options={presetOptions}
            value={preset}
            onChange={(next) => {
              setPreset(next);
              if (next === "top-tokens") setSortBy("totalTokens");
              else if (next === "slow-ttft") setSortBy("ttftMs");
            }}
          />
          <PaperSegmented
            role="group"
            size="small"
            overflow="wrap"
            ariaLabel={tr("shared.usage.drill.sortAria", "明细排序方式")}
            options={ledgerSortOptions}
            value={sortBy}
            onChange={(next) => {
              setPreset("all");
              setSortBy(next);
            }}
          />
        </div>

        <Notice
          tone="info"
          text={tr("shared.usage.drill.info", "明细仅记录脱敏元数据（模型、归因、Token 与状态），不包含提示词或回复正文。")}
        />
        {error && <Notice tone="error" text={error} />}

        <div className="sp-usage-drill-table">
          <div className="sp-usage-drill-count sp-meta">
            {isLedgerLoading
              ? tr("shared.usage.drill.loading", "正在加载明细…")
              : result
                ? tr("shared.usage.drill.matched", "共匹配 {total} 条，当前显示前 {shown} 条", {
                    total: fmtCount(result.totalMatched),
                    shown: fmtCount(result.entries.length),
                  })
                : ""}
          </div>
          <DataTable
            columns={columns}
            rows={result?.entries ?? []}
            rowKey={(entry, idx) => `${entry.id}-${idx}`}
            loading={isLedgerLoading}
            loadingRows={5}
            loadingLabel={tr("shared.usage.drill.loading", "正在加载明细…")}
            empty={<EmptyState inline text={tr("shared.usage.drill.empty", "该切片暂无可下钻的明细记录。")} />}
          />
        </div>
      </div>
    </LightDialog>
  );
}
