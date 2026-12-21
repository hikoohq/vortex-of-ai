import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button, EmptyState, StatusBadge } from "../controls.js";
import { HelpTip } from "../help-tip.js";
import { SearchInput } from "../inputs.js";
import { PaperSegmented, type PaperSegmentedOption } from "../sliding-indicator.js";
import type { HarnessEntry } from "../harness-manager.js";
import {
  buildHarnessCapabilityMatrix,
  filterHarnessMatrixRows,
  summarizeHarnessMatrix,
  type HarnessMatrixAdapterInput,
  type HarnessMatrixRow,
  type MatrixCellBadge,
  type MatrixFilterPreset,
} from "./harness-capability-matrix-model.js";

export interface HarnessCapabilityMatrixProps {
  adapters: readonly HarnessMatrixAdapterInput[];
  harnesses: readonly HarnessEntry[];
  loading?: boolean;
  onClose?: () => void;
  onSelectHarness?: (harnessId: string) => void;
  onScanHarness?: (targetId?: string) => void;
  className?: string;
}

function MatrixCell({ cell, compact = false }: { cell: MatrixCellBadge; compact?: boolean }) {
  const isDash = cell.label === "—";
  return (
    <div className={`sp-hm-cell${compact ? " is-compact" : ""}`} title={cell.title ?? cell.detail ?? cell.label}>
      {isDash ? (
        <span className="sp-hm-dash" aria-label={tr("shared.matrix.notApplicable", "不适用")}>
          —
        </span>
      ) : (
        <span className="sp-hm-pill" data-tone={cell.tone}>
          <span className="sp-hm-dot" aria-hidden="true" />
          <span className="sp-hm-pill-text">{cell.label}</span>
        </span>
      )}
      {cell.detail && <span className="sp-hm-sub">{cell.detail}</span>}
    </div>
  );
}

/**
 * Full-width capability matrix for all loaded Harness adapters.
 * 100% driven by live `harnesses.list` adapter capabilities & local registrations.
 */
export function HarnessCapabilityMatrix({
  adapters,
  harnesses,
  loading = false,
  onClose,
  onSelectHarness,
  onScanHarness,
  className = "",
}: HarnessCapabilityMatrixProps) {
  const locale = useUiLocale();
  const [preset, setPreset] = useState<MatrixFilterPreset>("all");
  const [query, setQuery] = useState("");
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [scrollState, setScrollState] = useState<{ canLeft: boolean; canRight: boolean }>({
    canLeft: false,
    canRight: false,
  });

  const syncScrollIndicators = useCallback(() => {
    const el = viewportRef.current;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    const canLeft = maxScroll > 2 && el.scrollLeft > 2;
    const canRight = maxScroll > 2 && el.scrollLeft < maxScroll - 2;
    setScrollState((prev) =>
      prev.canLeft === canLeft && prev.canRight === canRight ? prev : { canLeft, canRight },
    );
  }, []);

  useEffect(() => {
    if (!onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], .paper-popover, [role="listbox"]')) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const allRows = useMemo(
    () => buildHarnessCapabilityMatrix(adapters, harnesses),
    [adapters, harnesses, locale],
  );
  const summary = useMemo(() => summarizeHarnessMatrix(allRows), [allRows]);
  const visibleRows = useMemo(
    () => filterHarnessMatrixRows(allRows, preset, query),
    [allRows, preset, query],
  );

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    syncScrollIndicators();
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(syncScrollIndicators) : 0;
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => syncScrollIndicators()) : null;
    ro?.observe(el);
    window.addEventListener("resize", syncScrollIndicators);
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", syncScrollIndicators);
    };
  }, [syncScrollIndicators, visibleRows.length, locale]);

  const filterOptions = useMemo<readonly PaperSegmentedOption<MatrixFilterPreset>[]>(
    () => [
      { value: "all", label: tr("shared.matrix.filterAll", "全部"), count: summary.total },
      { value: "installed", label: tr("shared.matrix.filterInstalled", "已登记"), count: summary.installed },
      { value: "ga", label: tr("shared.matrix.filterGa", "稳定主力"), count: summary.ga },
      { value: "managed", label: tr("shared.matrix.filterManaged", "支持全托管"), count: summary.managed },
      { value: "gateway", label: tr("shared.matrix.filterGateway", "支持网关"), count: summary.gateway },
    ],
    [locale, summary],
  );

  const handleRowAction = (row: HarnessMatrixRow) => {
    if (row.primaryHarnessId && onSelectHarness) {
      onSelectHarness(row.primaryHarnessId);
    } else if (!row.unverified && onScanHarness) {
      onScanHarness(row.targetId);
    }
  };

  return (
    <section
      className={`sp-hm-root${className ? ` ${className}` : ""}`}
      aria-label={tr("shared.matrix.title", "AI 引擎能力支持一览")}
      data-harness-capability-matrix=""
    >
      <header className="sp-hm-head">
        <div className="sp-hm-head-copy">
          <div className="sp-hm-title-row">
            {onClose && (
              <Button
                size="small"
                variant="quiet"
                className="sp-hm-back-btn"
                data-action="close-capability-matrix"
                onClick={onClose}
              >
                <svg className="sp-hm-ico" viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m15 6-6 6 6 6" />
                </svg>
                {tr("shared.matrix.back", "返回列表")}
              </Button>
            )}
            <h2 className="sp-hm-title">{tr("shared.matrix.title", "AI 引擎能力支持一览")}</h2>
            <HelpTip
              fieldLabel={tr("shared.matrix.title", "AI 引擎能力支持一览")}
              content={tr(
                "shared.matrix.subtitle",
                "数据实时来自已加载的 Harness 适配器能力声明与本机登记状态，如实区分主力 GA、公测 Beta、桌面派发/无头与网关接入方式。",
              )}
            />
            <span className="sp-hm-count" aria-label={tr("shared.matrix.countAria", "共 {count} 家引擎", { count: summary.total })}>
              {summary.total}
            </span>
          </div>
        </div>
        <div className="sp-hm-head-actions">
          {onScanHarness && (
            <Button size="small" variant="primary" onClick={() => onScanHarness()}>
              {tr("shared.identity.scanBtn", "扫描引擎")}
            </Button>
          )}
        </div>
      </header>

      <div className="sp-hm-controls">
        <PaperSegmented
          size="small"
          overflow="wrap"
          ariaLabel={tr("shared.matrix.filterAria", "按能力筛选引擎")}
          options={filterOptions}
          value={preset}
          onChange={setPreset}
        />
        <div className="sp-hm-controls-end">
          <SearchInput
            className="sp-hm-search"
            value={query}
            onChange={setQuery}
            placeholder={tr("shared.matrix.searchPlaceholder", "搜索引擎名、ID 或协议…")}
            label={tr("shared.matrix.searchLabel", "搜索引擎")}
          />
          <span className="sp-hm-showing">
            {tr("shared.matrix.showing", "显示 {visible} / {total}", {
              visible: visibleRows.length,
              total: summary.total,
            })}
          </span>
          {scrollState.canRight && (
            <button
              type="button"
              className="sp-hm-scroll-hint"
              onClick={() => {
                const el = viewportRef.current;
                if (!el) return;
                el.scrollBy({ left: Math.max(220, Math.round(el.clientWidth * 0.55)), behavior: "smooth" });
              }}
            >
              {tr("shared.matrix.scrollRightHint", "向右滚动查看用量与额度 →")}
            </button>
          )}
        </div>
      </div>

      <div
        className="sp-hm-table-frame"
        data-scroll-left={scrollState.canLeft ? "true" : undefined}
        data-scroll-right={scrollState.canRight ? "true" : undefined}
      >
      <div
        ref={viewportRef}
        className="sp-hm-table-viewport"
        onScroll={syncScrollIndicators}
      >
        {loading && allRows.length === 0 ? (
          <div className="sp-hm-empty">
            <EmptyState
              center
              title={tr("shared.feedback.loading", "正在载入")}
              text={tr("shared.matrix.loadingText", "正在读取已加载的 AI 引擎能力声明…")}
            />
          </div>
        ) : allRows.length === 0 ? (
          <div className="sp-hm-empty">
            <EmptyState
              center
              title={tr("shared.matrix.emptyAdaptersTitle", "暂未加载引擎适配器")}
              text={tr("shared.matrix.emptyAdaptersText", "当前宿主尚未返回 Harness 适配器清单，请稍后刷新重试。")}
            />
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="sp-hm-empty">
            <EmptyState
              center
              title={tr("shared.card.empty", "没有符合条件的条目")}
              text={tr("shared.matrix.emptyFilteredText", "尝试切换筛选分组或清空关键词。")}
              actions={
                <Button
                  size="small"
                  onClick={() => {
                    setPreset("all");
                    setQuery("");
                  }}
                >
                  {tr("shared.filter.reset", "重置筛选")}
                </Button>
              }
            />
          </div>
        ) : (
          <table className="sp-hm-table">
            <thead>
              <tr>
                <th scope="col" className="sp-hm-col-engine">
                  {tr("shared.matrix.colEngine", "引擎与接入方式")}
                </th>
                <th scope="col" className="sp-hm-col-scenario">
                  {tr("shared.matrix.colScenario", "适用场景")}
                </th>
                <th scope="col" className="sp-hm-col-gateway">
                  {tr("shared.matrix.colGateway", "网关接入")}
                </th>
                <th scope="col" className="sp-hm-col-model">
                  {tr("shared.matrix.colModel", "切自带模型")}
                </th>
                <th scope="col" className="sp-hm-col-compact">
                  {tr("shared.matrix.colMcp", "MCP")}
                </th>
                <th scope="col" className="sp-hm-col-skill">
                  {tr("shared.matrix.colSkill", "Skill")}
                </th>
                <th scope="col" className="sp-hm-col-compact">
                  {tr("shared.matrix.colIsolation", "配置与账号隔离")}
                </th>
                <th scope="col" className="sp-hm-col-usage">
                  {tr("shared.matrix.colUsage", "用量与额度")}
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((row) => {
                const interactive = Boolean(
                  (row.primaryHarnessId && onSelectHarness) || (!row.unverified && onScanHarness),
                );
                return (
                  <tr
                    key={row.targetId}
                    className={`sp-hm-row${row.unverified ? " is-unverified" : ""}${row.installedCount > 0 ? " is-installed" : ""}`}
                    data-target-id={row.targetId}
                    data-access-mode={row.accessMode}
                    data-release-tier={row.releaseTier}
                  >
                    <th scope="row" className="sp-hm-col-engine">
                      <div className="sp-hm-engine-cell">
                        <div className="sp-hm-engine-top">
                          {interactive ? (
                            <button
                              type="button"
                              className="sp-hm-engine-link"
                              title={
                                row.primaryHarnessId
                                  ? tr("shared.matrix.openDetailTitle", "{name}（{id}）· 点击查看引擎详情", {
                                      name: row.displayName,
                                      id: row.targetId,
                                    })
                                  : tr("shared.matrix.scanTargetTitle", "{name}（{id}）· 尚未登记，点击扫描本机安装", {
                                      name: row.displayName,
                                      id: row.targetId,
                                    })
                              }
                              onClick={() => handleRowAction(row)}
                            >
                              <span className="sp-hm-engine-name">{row.displayName}</span>
                            </button>
                          ) : (
                            <span className="sp-hm-engine-name" title={`${row.displayName} (${row.targetId})`}>
                              {row.displayName}
                            </span>
                          )}
                          {row.installedCount > 0 && (
                            <StatusBadge
                              tone={row.availableCount > 0 ? "ok" : "waiting"}
                              plain
                              className="sp-hm-installed-badge"
                            >
                              {row.installedCount > 1
                                ? tr("shared.matrix.installedMany", "已登记 {count}", { count: row.installedCount })
                                : tr("shared.matrix.installedOne", "已登记")}
                            </StatusBadge>
                          )}
                        </div>
                        <div className="sp-hm-engine-meta">
                          <span
                            className="sp-hm-tier-tag"
                            data-tier={row.releaseTier}
                            title={row.releaseTierTitle}
                          >
                            {row.releaseTierLabel}
                          </span>
                          <span className="sp-hm-access-tag" data-mode={row.accessMode}>
                            {row.accessLabel}
                          </span>
                          {row.accessTags.map((tag) => (
                            <span key={tag} className="sp-hm-extra-tag">
                              {tag}
                            </span>
                          ))}
                          <code className="sp-hm-target-id" title={row.targetId}>
                            {row.targetId}
                          </code>
                        </div>
                      </div>
                    </th>
                    <td className="sp-hm-col-scenario">
                      <MatrixCell cell={row.scenario} />
                    </td>
                    <td className="sp-hm-col-gateway">
                      <MatrixCell cell={row.gateway} />
                    </td>
                    <td className="sp-hm-col-model">
                      <MatrixCell cell={row.model} compact />
                    </td>
                    <td className="sp-hm-col-compact">
                      <MatrixCell cell={row.mcp} compact />
                    </td>
                    <td className="sp-hm-col-skill">
                      <MatrixCell cell={row.skill} compact />
                    </td>
                    <td className="sp-hm-col-compact">
                      <MatrixCell cell={row.isolation} compact />
                    </td>
                    <td className="sp-hm-col-usage">
                      <MatrixCell cell={row.usageQuota} compact />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      </div>
    </section>
  );
}
