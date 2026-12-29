import { useState } from "react";
import { tr } from "../../i18n.js";
import { useUiBridge, useUiLocale } from "../bridge.js";
import { Button, StatusBadge } from "../controls.js";
import { PaperTooltip } from "../popover.js";
import {
  buildQuotaTooltipWindows,
  formatBurnRateHint,
  formatCompactResetSlot,
  formatCurrencyAmountIntl,
  formatExactTimestamp,
  formatFreshnessAgo,
  formatQuotaAmount,
  formatQuotaMessage,
  formatQuotaPercent,
  formatQuotaReset,
  formatQuotaTooltipWindowsText,
  groupQuotaWindows,
  isSafeHttpsUrl,
  QuotaRefreshButton,
} from "../quota-display.js";
import { shouldOmitQuotaBucketPrefix } from "../quota-window-labels.js";
import { isUnobservedQuotaTimestamp } from "../quota-subscription-model.js";
import { useQuotaExpiryWakeup, useQuotaLocalClock } from "./hooks.js";
import { SubscriptionExpiryControl } from "./SubscriptionExpiryControl.js";
import {
  earliestDisplayResetMs,
  effectiveRateLimitCooldownUntil,
  formatQuotaDisplayStateLabel,
  formatUnsupportedReasonCopy,
  hasRenderableQuotaMetrics,
  projectDisplayQuota,
  resolveQuotaStatusTone,
  resolveQuotaVisualTone,
  resolveSourceBadgeInfo,
  type QuotaMetricGridProps,
  type QuotaUnsupportedReason,
} from "./types.js";

/**
 * Form 2: Unified detail-page / drawer / overview quota metric grid.
 * Renders horizontal responsive window tiles, balance & paid-credits callouts,
 * freshness/countdown metadata, and honest degraded empty/unsupported cards.
 */
export function QuotaMetricGrid({
  snapshot,
  fullSnapshot,
  omitBucketPrefix = false,
  title,
  subtitle,
  sourceLabel,
  sourceKind,
  showSourceBadge = false,
  unsupportedReason,
  guidance,
  consoleUrl,
  canRefresh = true,
  refreshing = false,
  refreshDisabled = false,
  refreshDisabledReason,
  refreshLabel,
  refreshFeedback = null,
  onRefresh,
  onSwitchGateway,
  onRepairAuth,
  subscriptionTarget,
  actions,
  variant = "default",
  showHonestEmpty = true,
  className = "",
}: QuotaMetricGridProps) {
  const locale = useUiLocale();
  const bridge = useUiBridge();
  const [expandedPools, setExpandedPools] = useState<Record<string, boolean>>({});

  const autoExpiryClockNeeded = (() => {
    const expiresAt = snapshot?.subscriptionExpiresAt;
    if (!expiresAt) return false;
    const remainingMs = Date.parse(expiresAt) - Date.now();
    return Number.isFinite(remainingMs) && Math.abs(remainingMs) <= 86_400_000;
  })();
  const hasTimed = Boolean(
    snapshot &&
      snapshot.state !== "unsupported" &&
      (snapshot.resetsAt ||
        effectiveRateLimitCooldownUntil(snapshot) ||
        snapshot.burnRate?.projectedExhaustedAt ||
        snapshot.windows?.some((w) => Boolean(w.resetsAt)) ||
        autoExpiryClockNeeded),
  );
  const nowMs = useQuotaLocalClock(hasTimed);
  const projected = projectDisplayQuota(snapshot, nowMs);
  const hasMetrics = hasRenderableQuotaMetrics(projected, nowMs);
  useQuotaExpiryWakeup(hasMetrics ? earliestDisplayResetMs(projected, nowMs) : null);

  if (!hasMetrics && !showHonestEmpty) return null;

  const resolvedReason: QuotaUnsupportedReason =
    unsupportedReason ??
    projected?.unsupportedReason ??
    (projected?.errorKind === "retired"
      ? "retired"
      : projected?.state === "unsupported"
        ? "unsupported"
        : "not-queried");

  const effectiveConsoleUrl = (() => {
    const candidate = consoleUrl ?? projected?.consoleUrl;
    return isSafeHttpsUrl(candidate) ? candidate!.trim() : null;
  })();

  const openConsole = () => {
    if (!effectiveConsoleUrl) return;
    if (bridge?.openExternal) {
      void bridge.openExternal(effectiveConsoleUrl).catch(() => undefined);
    } else if (typeof window !== "undefined") {
      window.open(effectiveConsoleUrl, "_blank", "noopener,noreferrer");
    }
  };

  const sourceBadge = showSourceBadge
    ? resolveSourceBadgeInfo(sourceKind ?? projected?.scope, sourceLabel)
    : null;

  const isRefreshButtonDisabled = refreshDisabled;
  const refreshTooltip = refreshDisabledReason || undefined;

  const tone = projected
    ? resolveQuotaVisualTone(projected.state, {
        errorKind: projected.errorKind,
        paidCreditsFallback: projected.paidCreditsFallback,
        stale: projected.stale,
      })
    : "idle";

  const statusTone = projected
    ? resolveQuotaStatusTone(projected.state, {
        errorKind: projected.errorKind,
        paidCreditsFallback: projected.paidCreditsFallback,
        stale: projected.stale,
      })
    : "idle";

  const freshnessText = projected ? formatFreshnessAgo(projected.checkedAt, nowMs) : null;
  const exactCheckedAt = projected ? formatExactTimestamp(projected.checkedAt, locale) : null;
  const freshnessTitle = exactCheckedAt
    ? tr("shared.quota.freshExact", "上次更新：{time}", { time: exactCheckedAt })
    : undefined;
  const omitPrefix = omitBucketPrefix && shouldOmitQuotaBucketPrefix(projected?.windows);
  const groupedWindows = projected
    ? groupQuotaWindows(projected.windows, projected.bucketsGrouped, { omitBucketPrefix: omitPrefix })
    : [];
  const fullTip = buildQuotaTooltipWindows(projected, fullSnapshot ?? projected?.fullSnapshot ?? null, nowMs);
  const fullTipText = fullTip.expanded ? formatQuotaTooltipWindowsText(fullTip.rows, nowMs) : "";

  const hasAmount =
    projected !== null &&
    typeof projected.remaining === "number" &&
    Number.isFinite(projected.remaining);
  const formattedAmount = hasAmount
    ? typeof projected.limit === "number" && Number.isFinite(projected.limit) && projected.limit > 0
      ? `${formatCurrencyAmountIntl(projected.remaining!, projected.unit, locale)} / ${formatCurrencyAmountIntl(projected.limit, projected.unit, locale)}`
      : formatCurrencyAmountIntl(projected.remaining!, projected.unit, locale)
    : null;
  const balanceRemPct =
    hasAmount &&
    typeof projected.limit === "number" &&
    Number.isFinite(projected.limit) &&
    projected.limit > 0
      ? Math.max(0, Math.min(100, (projected.remaining! / projected.limit) * 100))
      : null;

  const breakdown = (projected?.balanceBreakdown ?? []).filter(
    (item) => typeof item.amount === "number" && Number.isFinite(item.amount),
  );

  const isRetryCooldown = Boolean(
    projected &&
      (projected.state === "rate_limited" ||
        (projected.source === "runtime-error" && projected.state === "exhausted")) &&
      (projected.resetsAt || projected.cooldownUntil),
  );
  const hasAnyWindowReset = Boolean(
    (projected?.windows ?? []).some((w) => Boolean(w.resetsAt)),
  );
  const topReset = projected
    ? isRetryCooldown
      ? formatQuotaReset(projected.resetsAt ?? projected.cooldownUntil, locale, nowMs, "retry")
      : !hasAnyWindowReset
        ? formatQuotaReset(projected.resetsAt, locale, nowMs, "reset")
        : null
    : null;

  const staleNotice =
    projected && (projected.stale || projected.errorKind === "transient")
      ? freshnessText
        ? tr("shared.quota.staleHint", "上次成功于 {ago} · 暂未连上，可重试", { ago: freshnessText })
        : tr("shared.quota.staleHintPlain", "当前显示上次有效快照 · 可重试刷新")
      : null;

  const deterministicNotice =
    projected?.errorKind === "auth"
      ? tr("shared.quota.error.auth", "凭据无效或已过期，请检查并重新填写 Key 或重新登录。")
      : projected?.errorKind === "retired"
        ? tr("shared.quota.error.retired", "该供应商已下线余额查询接口，请前往官方控制台查看。")
        : projected?.errorKind === "parse"
          ? tr("shared.quota.error.parse", "上游返回格式异常，暂无法解析额度。")
          : null;

  const rawDisplayMsg = projected
    ? formatQuotaMessage({
        ...projected,
        scope: projected.scope ?? "harness",
        scopeId: projected.scopeId ?? "",
        state: projected.state === "rate_limited" ? "exhausted" : projected.state,
        source: projected.source ?? "adapter-query",
        checkedAt: projected.checkedAt ?? "",
      })
    : null;

  const effectiveGuidance = guidance?.trim() || projected?.guidance?.trim() || null;
  const burnRateText = projected ? formatBurnRateHint(projected.burnRate, nowMs) : null;
  const showSwitchGateway = Boolean(
    onSwitchGateway &&
      projected &&
      (projected.state === "low" ||
        projected.state === "exhausted" ||
        projected.state === "rate_limited"),
  );

  const emptyCopy = !hasMetrics
    ? formatUnsupportedReasonCopy(resolvedReason, effectiveGuidance ?? rawDisplayMsg ?? undefined)
    : null;

  const badgeText = hasMetrics
    ? formatQuotaDisplayStateLabel(projected!)
    : projected?.statusLabel?.trim() || emptyCopy!.badge;

  const showHeader = Boolean(
    title ||
      subtitle ||
      sourceBadge ||
      projected?.planLabel ||
      subscriptionTarget ||
      badgeText ||
      freshnessText ||
      topReset ||
      effectiveConsoleUrl ||
      (onRefresh && canRefresh) ||
      actions,
  );
  const subMeta = projected ?? snapshot ?? null;
  const displayCheckedAt =
    projected?.checkedAt && !isUnobservedQuotaTimestamp(projected.checkedAt)
      ? projected.checkedAt
      : undefined;

  const gridNode = (
    <section
      className={[
        "sp-qgrid",
        `sp-qgrid--${variant}`,
        `is-${tone}`,
        projected?.state === "rate_limited" ? "is-rate-limited" : "",
        projected?.paidCreditsFallback ? "is-paid" : "",
        projected?.stale ? "is-stale" : "",
        !hasMetrics ? "is-empty" : "",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-quota-scope={projected?.scope}
      data-quota-state={projected?.state ?? "unknown"}
      data-quota-error-kind={projected?.errorKind}
      data-quota-unsupported-reason={!hasMetrics ? resolvedReason : undefined}
    >
      {showHeader && (
        <header className="sp-qgrid-head">
          <div className="sp-qgrid-head-main">
            <div className="sp-qgrid-title-row">
              {title && <span className="sp-qgrid-title">{title}</span>}
              {sourceBadge && (
                <span className={`sp-qbadge-src is-${sourceBadge.kind}`}>{sourceBadge.label}</span>
              )}
              {projected?.planLabel && (
                <span className="sp-qgrid-plan">{projected.planLabel}</span>
              )}
              <StatusBadge tone={hasMetrics ? statusTone : "idle"}>{badgeText}</StatusBadge>
              {subscriptionTarget && (
                <SubscriptionExpiryControl
                  scope={subscriptionTarget.scope}
                  scopeId={subscriptionTarget.scopeId}
                  subjectName={subscriptionTarget.subjectName}
                  subscriptionExpiresAt={subMeta?.subscriptionExpiresAt}
                  subscriptionOverride={subMeta?.subscriptionOverride}
                  nowMs={nowMs}
                  variant="compact"
                  showShortDate
                  onSaved={subscriptionTarget.onSaved}
                />
              )}
            </div>
            {subtitle && <div className="sp-qgrid-subtitle">{subtitle}</div>}
          </div>

          <div className="sp-qgrid-head-end">
            {topReset && <span className="sp-qgrid-meta-chip sp-mono">{topReset}</span>}
            {!topReset && freshnessText && displayCheckedAt && !staleNotice && !deterministicNotice && (
              <time
                className="sp-qgrid-freshness"
                dateTime={displayCheckedAt}
                title={freshnessTitle}
              >
                {freshnessText}
              </time>
            )}
            {effectiveConsoleUrl && (
              <Button size="small" variant="quiet" onClick={openConsole}>
                {tr("shared.quota.openConsole", "前往控制台 ↗")}
              </Button>
            )}
            {onRefresh && canRefresh && (
              <QuotaRefreshButton
                refreshing={refreshing}
                disabled={isRefreshButtonDisabled}
                currentCheckedAt={snapshot?.checkedAt ?? null}
                externalFeedback={refreshFeedback}
                label={refreshLabel}
                title={refreshTooltip}
                onRefresh={onRefresh}
              />
            )}
            {actions}
          </div>
        </header>
      )}

      {!hasMetrics && emptyCopy ? (
        <div className="sp-qgrid-empty" data-quota-honest-empty={resolvedReason}>
          <div className="sp-qgrid-empty-copy">
            <p className="sp-qgrid-empty-title">{emptyCopy.title}</p>
            <p className="sp-qgrid-empty-guidance">{emptyCopy.guidance}</p>
          </div>
          {(effectiveConsoleUrl || (projected?.errorKind === "auth" && onRepairAuth) || showSwitchGateway) && (
            <div className="sp-qgrid-empty-actions">
              {projected?.errorKind === "auth" && onRepairAuth && (
                <Button size="small" variant="default" onClick={onRepairAuth}>
                  {tr("shared.harnessAccounts.reSignIn", "重新配置")}
                </Button>
              )}
              {showSwitchGateway && onSwitchGateway && (
                <Button size="small" variant="quiet" onClick={onSwitchGateway}>
                  {tr("shared.quota.switchGateway", "切换模型网关")}
                </Button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="sp-qgrid-body">
          {groupedWindows.length > 0 && (
            <div className="sp-qgrid-tiles">
              {groupedWindows.map((row) => {
                const pctText = row.remainingPct !== null ? formatQuotaPercent(row.remainingPct) : null;
                const usedText = row.usedPercent !== null ? formatQuotaPercent(row.usedPercent) : null;
                const resetCompact = formatCompactResetSlot(row.resetsAt, nowMs, row.remainingPct);
                const resetFull = formatQuotaReset(row.resetsAt, locale, nowMs, "reset");
                const winAmount = formatQuotaAmount(row.remaining, row.limit, row.unit);
                const hasPoolModels = row.sharedModels.length > 1 || row.memberCount > 1;
                const poolOpen = Boolean(expandedPools[row.id]);
                const elapsedTip = tr(
                  "shared.quota.resetElapsedTip",
                  "当前周期已过重置时间，按满额展示；下次请求后自动同步上游最新值",
                );
                const rawTip =
                  row.outOfRange && row.rawRemainingPct !== null
                    ? `${row.label}: ${Math.round(row.rawRemainingPct)}%`
                    : undefined;

                const tileTone =
                  row.tone === "ok" && (projected?.stale || projected?.errorKind === "transient")
                    ? "warn"
                    : row.tone;

                return (
                  <div
                    key={row.id}
                    className={`sp-qgrid-tile is-${tileTone}${row.resetElapsed ? " is-reset-elapsed" : ""}`}
                    data-quota-window={row.key}
                    data-reset-elapsed={row.resetElapsed ? "true" : undefined}
                  >
                    <div className="sp-qgrid-tile-head">
                      <div className="sp-qgrid-tile-label-wrap">
                        <span className="sp-qgrid-tile-label" title={fullTip.expanded ? fullTipText : row.fullLabel}>
                          {row.label}
                        </span>
                        {hasPoolModels && (
                          <button
                            type="button"
                            className={`sp-qgrid-pool-btn${poolOpen ? " is-open" : ""}`}
                            aria-expanded={poolOpen}
                            onClick={() =>
                              setExpandedPools((prev) => ({ ...prev, [row.id]: !prev[row.id] }))
                            }
                          >
                            <span>
                              {tr("shared.quota.sharedPool", "同窗×{count}", {
                                count: Math.max(row.memberCount, row.sharedModels.length),
                              })}
                            </span>
                            <svg className="sp-qgrid-pool-chevron" viewBox="0 0 12 12" aria-hidden="true">
                              <path d="M2.5 4.5L6 8l3.5-3.5" vectorEffect="non-scaling-stroke" />
                            </svg>
                          </button>
                        )}
                      </div>
                      <span
                        className="sp-qgrid-tile-pct sp-mono"
                        title={rawTip ?? winAmount ?? undefined}
                      >
                        {pctText !== null ? `${pctText}%` : (winAmount ?? "—")}
                      </span>
                    </div>

                    <div
                      className="sp-qgrid-track"
                      role="progressbar"
                      aria-label={
                        pctText !== null
                          ? `${row.label} ${tr("shared.quota.remainingPct", "剩 {pct}%", { pct: pctText })}`
                          : row.label
                      }
                      aria-valuenow={pctText !== null ? Number(pctText) : undefined}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <span
                        className="sp-qgrid-fill"
                        style={{
                          transform: `scaleX(${Math.max(0, Math.min(1, (row.remainingPct ?? 0) / 100))})`,
                        }}
                      />
                    </div>

                    <div className="sp-qgrid-tile-meta">
                      <span className="sp-qgrid-tile-sub sp-mono">
                        {winAmount && pctText !== null
                          ? winAmount
                          : usedText !== null
                            ? tr("shared.quota.grid.usedPct", "已用 {pct}%", { pct: usedText })
                            : ""}
                      </span>
                      {resetCompact ? (
                        <span
                          className="sp-qgrid-tile-reset sp-mono"
                          title={resetFull ?? undefined}
                        >
                          {resetCompact}
                        </span>
                      ) : row.resetElapsed ? (
                        <span className="sp-qgrid-tile-reset is-elapsed" title={elapsedTip}>
                          {tr("shared.quota.resetElapsed", "已重置")}
                        </span>
                      ) : null}
                    </div>

                    {hasPoolModels && (
                      <div className="sp-collapse" data-open={poolOpen ? "true" : "false"}>
                        <div className="sp-collapse-inner">
                          <div className="sp-qgrid-pool-models">
                            {row.sharedModels.map((model) => (
                              <span key={model} className="sp-qgrid-pool-model sp-mono" title={model}>
                                {model}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {(formattedAmount || breakdown.length > 0) && (
            <div className="sp-qgrid-balance">
              {formattedAmount && (
                <div className="sp-qgrid-balance-main">
                  <span className="sp-qgrid-balance-label">
                    {projected?.paidCreditsFallback
                      ? tr("shared.quota.state.paidCredits", "使用付费积分")
                      : tr("shared.quota.grid.balanceTitle", "可用余额")}
                  </span>
                  <span className={`sp-qgrid-balance-val sp-mono is-${tone}`}>
                    {formattedAmount}
                  </span>
                </div>
              )}

              {groupedWindows.length === 0 && balanceRemPct !== null && (
                <div
                  className="sp-qgrid-track"
                  role="progressbar"
                  aria-label={tr("shared.quota.remainingPct", "剩 {pct}%", {
                    pct: formatQuotaPercent(balanceRemPct),
                  })}
                  aria-valuenow={Number(formatQuotaPercent(balanceRemPct))}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <span
                    className="sp-qgrid-fill"
                    style={{ transform: `scaleX(${Math.max(0, Math.min(1, balanceRemPct / 100))})` }}
                  />
                </div>
              )}

              {breakdown.length > 0 && (
                <div
                  className="sp-qgrid-breakdown"
                  aria-label={tr("shared.quota.breakdownTitle", "余额明细")}
                >
                  {breakdown.map((item, idx) => (
                    <span key={`${item.label}-${idx}`} className="sp-qgrid-breakdown-item">
                      <span className="sp-qgrid-breakdown-label">{item.label}</span>
                      <span className="sp-qgrid-breakdown-val sp-mono">
                        {formatCurrencyAmountIntl(item.amount, item.unit, locale)}
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {projected?.paidCreditsFallback && (
            <p className="sp-qgrid-callout is-warn" data-quota-paid-fallback="true">
              {tr(
                "shared.quota.grid.paidCreditsNote",
                "当前免费订阅窗口已满，正在消耗付费积分；启用顺序池时会优先切换至仍有免费窗口的账号。",
              )}
            </p>
          )}

          {projected?.state === "rate_limited" && !deterministicNotice && (
            <p className="sp-qgrid-callout is-warn" data-quota-rate-limited="true">
              {rawDisplayMsg ||
                tr(
                  "shared.quota.grid.rateLimitedNote",
                  "上游临时限流（429），等待冷却结束后将自动恢复可用。",
                )}
            </p>
          )}

          {burnRateText && (
            <p className="sp-qgrid-advisory" data-quota-burn-rate="">
              {burnRateText}
            </p>
          )}

          {staleNotice && (
            <p
              className="sp-qgrid-stale"
              data-quota-stale=""
              data-checked-at={projected?.checkedAt}
              title={freshnessTitle}
            >
              {staleNotice}
            </p>
          )}

          {deterministicNotice && (
            <div className="sp-qgrid-error-bar" data-quota-deterministic-error={projected?.errorKind}>
              <span className="sp-qgrid-msg">{deterministicNotice}</span>
              <div className="sp-qgrid-error-actions">
                {projected?.errorKind === "auth" && onRepairAuth && (
                  <Button size="small" variant="default" onClick={onRepairAuth}>
                    {tr("shared.harnessAccounts.reSignIn", "重新配置")}
                  </Button>
                )}
              </div>
            </div>
          )}

          {effectiveGuidance && effectiveGuidance !== deterministicNotice && (
            <p className="sp-qgrid-msg">{effectiveGuidance}</p>
          )}

          {rawDisplayMsg &&
            !deterministicNotice &&
            projected?.state !== "rate_limited" &&
            !projected?.paidCreditsFallback &&
            rawDisplayMsg !== effectiveGuidance && <p className="sp-qgrid-msg">{rawDisplayMsg}</p>}

          {showSwitchGateway && onSwitchGateway && (
            <div className="sp-qgrid-foot">
              <Button
                size="small"
                variant="quiet"
                data-action="quota-switch-gateway"
                onClick={onSwitchGateway}
              >
                {tr("shared.quota.switchGateway", "切换模型网关")}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
  return fullTip.expanded && fullTipText ? (
    <PaperTooltip label={fullTipText} className="sp-qgrid-fulltip-anchor">
      {gridNode}
    </PaperTooltip>
  ) : (
    gridNode
  );
}
