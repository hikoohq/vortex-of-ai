import { tr } from "../../i18n.js";
import { Notice } from "../controls.js";
import type {
  UnifiedUsageBudgetStatus,
  UnifiedUsageNativeMeta,
  UnifiedUsageSourceFilter,
  UsagePerspective,
} from "./types.js";
import { fmtBudgetUsd, fmtCompactTokens, fmtCount, fmtProjectedBudgetUsd } from "./usage-format.js";

export function UsageStatusBanners({
  perspective,
  validCustom,
  error,
  showDegradedNotice,
  budgetStatus,
  hasLegacyBuckets,
}: {
  perspective: UsagePerspective;
  validCustom: boolean;
  error: string | null;
  showDegradedNotice: boolean;
  budgetStatus: UnifiedUsageBudgetStatus | null;
  hasLegacyBuckets: boolean;
}) {
  return (
    <>
      {!validCustom && (
        <Notice
          tone="warn"
          text={tr("shared.usage.invalidCustom", "请选择有效的自定义日期区间（开始日期不得晚于结束日期）。")}
        />
      )}
      {error && <Notice tone="error" text={error} />}

      {showDegradedNotice && (
        <Notice
          tone="info"
          title={tr("shared.usage.degradedTitle", "网关当前未运行或未安装")}
          text={tr(
            "shared.usage.degradedText",
            "当前完整展示本机离线日志、官方账号池与核心运行时 Token 消耗；网关实流与 API 美元费用估算需网关在线。",
          )}
        />
      )}

      {perspective === "gateway" && budgetStatus && budgetStatus.alertLevel !== "none" && (() => {
        const month = fmtBudgetUsd(
          budgetStatus.monthUsd,
          budgetStatus.monthUnpricedRequests,
          budgetStatus.monthUsdKnown,
        );
        const projected = fmtProjectedBudgetUsd(
          budgetStatus.projectedMonthUsd,
          budgetStatus.monthUnpricedRequests,
          budgetStatus.monthUsdKnown,
        );
        const today = fmtBudgetUsd(
          budgetStatus.todayUsd,
          budgetStatus.todayUnpricedRequests,
          budgetStatus.todayUsdKnown,
        );
        const tokens = fmtCompactTokens(budgetStatus.todayTokens);
        return (
          <Notice
            tone={budgetStatus.alertLevel === "over" ? "error" : "warn"}
            title={
              budgetStatus.alertLevel === "over"
                ? tr("shared.usage.budgetOverTitle", "网关费用或用量已超过预算上限")
                : tr("shared.usage.budgetWarnTitle", "网关费用或用量接近预算上限")
            }
            text={
              projected === null
                ? tr(
                    "shared.usage.budgetNoticeNoProjection",
                    "本月已消耗 {month}，月末暂无法预测；今日 {today} · {tokens} Token。",
                    { month, today, tokens },
                  )
                : tr(
                    "shared.usage.budgetNotice",
                    "本月已消耗 {month}（预测月底 {projected}）；今日 {today} · {tokens} Token。",
                    { month, projected, today, tokens },
                  )
            }
          />
        );
      })()}

      {hasLegacyBuckets && (
        <Notice
          tone="info"
          text={tr(
            "shared.usage.legacyBuckets",
            "当前区间包含历史汇总桶，部分细粒度延迟与结构指标仅覆盖升级后的记录。",
          )}
        />
      )}
    </>
  );
}

export function shouldShowUsageNativeMetaStrip(
  perspective: UsagePerspective,
  effectiveSource: UnifiedUsageSourceFilter,
  nativeMeta?: UnifiedUsageNativeMeta | null,
): boolean {
  return Boolean(nativeMeta) && perspective !== "account-pool" && effectiveSource !== "gateway";
}

export function UsageNativeMetaStrip({
  nativeMeta,
  effectiveSource,
  open,
  onOpenChange,
}: {
  nativeMeta: UnifiedUsageNativeMeta;
  effectiveSource: UnifiedUsageSourceFilter;
  open?: boolean;
  onOpenChange?: (nextOpen: boolean) => void;
}) {
  const indexedFiles = Object.values(nativeMeta.targets).reduce(
    (sum, item) => sum + (item?.files ?? 0),
    0,
  );
  const scanText =
    nativeMeta.cacheHit && nativeMeta.filesScanned === 0
      ? tr("shared.usage.nativeCacheHit", "已复用 {files} 份本地日志缓存", {
          files: fmtCount(indexedFiles),
        })
      : tr("shared.usage.nativeScan", "增量扫描 {scanned}{ofTotal} 份本地日志{hit}", {
          scanned: fmtCount(nativeMeta.filesScanned),
          ofTotal: indexedFiles > nativeMeta.filesScanned ? ` / ${fmtCount(indexedFiles)}` : "",
          hit: nativeMeta.cacheHit ? tr("shared.usage.nativeHitSuffix", "（部分命中缓存）") : "",
        });
  const detailText = tr("shared.usage.nativeStrip", "{scan} · {ms}ms", {
    scan: scanText,
    ms: Math.round(nativeMeta.scanDurationMs),
  });
  const showDedup = effectiveSource === "all" && nativeMeta.dedupedNativeCount > 0;
  const hasNotices = Boolean(nativeMeta.notices && nativeMeta.notices.length > 0);

  return (
    <>
      <div className="sp-usage-native-strip sp-meta" data-usage-native-meta="">
        <details
          className="sp-usage-native-details"
          {...(open !== undefined ? { open } : {})}
          onToggle={(event) => {
            onOpenChange?.(event.currentTarget.open);
          }}
        >
          <summary className="sp-usage-native-summary" title={detailText}>
            <svg
              className="sp-usage-native-chevron"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6 3.5L10.5 8L6 12.5" />
            </svg>
            <span>{tr("shared.usage.nativeDiagLabel", "本地日志索引详情")}</span>
          </summary>
          <span className="sp-usage-native-detail-body sp-mono">{detailText}</span>
        </details>
        {showDedup && (
          <span className="sp-usage-dedup-tag">
            {tr("shared.usage.nativeDedup", "已自动去重 {count} 条重复记录", {
              count: fmtCount(nativeMeta.dedupedNativeCount),
            })}
          </span>
        )}
      </div>
      {hasNotices && (
        <Notice tone="info" text={nativeMeta.notices!.join(" ")} />
      )}
    </>
  );
}
