import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { tr } from "../../i18n.js";
import { useUiLocale } from "../bridge.js";
import { Button, EmptyState, Notice, StatusBadge } from "../controls.js";
import { formatQuotaReset, QuotaRefreshButton } from "../quota-display.js";
import { useQuotaLocalClock } from "./hooks.js";
import { QuotaInlineBadge } from "./QuotaInlineBadge.js";
import type { QuotaPoolMatrixProps, QuotaPoolMatrixRow } from "./types.js";

interface DragState {
  rowId: string;
  fromIndex: number;
  overIndex: number;
}

function reorderIds(ids: readonly string[], fromIndex: number, toIndex: number): string[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= ids.length || toIndex >= ids.length) {
    return [...ids];
  }
  const next = [...ids];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

/**
 * Form 3: Unified sequential pool matrix for Path of AI official accounts
 * and Gate of AI multi-route gateways.
 *
 * Drag reordering is strictly scoped to the dedicated drag handle button so
 * inputs inside `renderRowEditor` / `renderRowTitle` and 390px touch scrolling
 * are never intercepted.
 */
export function QuotaPoolMatrix({
  kind = "accounts",
  title,
  subtitle,
  strategyLabel,
  poolNotice,
  rows,
  loading = false,
  emptyText,
  emptyState,
  refreshingAll = false,
  canRefreshAll = true,
  refreshAllDisabled = false,
  refreshAllDisabledReason,
  refreshAllLabel,
  onRefreshAll,
  onRefreshRow,
  onMoveRow,
  onReorderRows,
  onSetPrimary,
  onToggleEnabled,
  onRemoveRow,
  onSelectRow,
  onToggleExpandRow,
  busyRowId = null,
  mutating = false,
  renderRowTitle,
  renderRowEditor,
  renderRowActions,
  renderRowFooter,
  headerActions,
  footer,
  className = "",
}: QuotaPoolMatrixProps) {
  const locale = useUiLocale();
  const listRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);

  const hasNoticeTimer = Boolean(poolNotice?.earliestResetAt);
  const nowMs = useQuotaLocalClock(hasNoticeTimer);

  const earliestResetLabel = poolNotice?.earliestResetAt
    ? formatQuotaReset(poolNotice.earliestResetAt, locale, nowMs, "reset")
    : null;

  const canDrag = Boolean(onReorderRows) && rows.length > 1 && !mutating;
  const canStepMove = Boolean(onMoveRow || onReorderRows) && rows.length > 1;

  const handleStepMove = useCallback(
    (rowId: string, index: number, direction: "up" | "down") => {
      if (mutating) return;
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= rows.length) return;
      if (onMoveRow) {
        void onMoveRow(rowId, direction);
        return;
      }
      if (onReorderRows) {
        const nextIds = reorderIds(
          rows.map((r) => r.id),
          index,
          targetIndex,
        );
        void onReorderRows(nextIds);
      }
    },
    [mutating, onMoveRow, onReorderRows, rows],
  );

  const cancelDrag = useCallback(() => {
    dragRef.current = null;
    setDragState(null);
  }, []);

  useEffect(() => {
    if (!dragState) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        cancelDrag();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [dragState, cancelDrag]);

  const computeDropIndex = useCallback((clientY: number): number => {
    const container = listRef.current;
    if (!container) return 0;
    const rowNodes = Array.from(
      container.querySelectorAll<HTMLElement>("[data-qmatrix-row-index]"),
    );
    if (!rowNodes.length) return 0;
    for (let i = 0; i < rowNodes.length; i += 1) {
      const rect = rowNodes[i]!.getBoundingClientRect();
      const midY = rect.top + rect.height / 2;
      if (clientY < midY) return i;
    }
    return rowNodes.length - 1;
  }, []);

  const handleDragPointerDown = (
    event: ReactPointerEvent<HTMLButtonElement>,
    row: QuotaPoolMatrixRow,
    index: number,
  ) => {
    if (!canDrag || busyRowId === row.id) return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    event.stopPropagation();
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events in tests without active pointers.
    }
    const next: DragState = { rowId: row.id, fromIndex: index, overIndex: index };
    dragRef.current = next;
    setDragState(next);
  };

  const handleDragPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = dragRef.current;
    if (!current) return;
    event.stopPropagation();
    const nextIndex = computeDropIndex(event.clientY);
    if (nextIndex !== current.overIndex) {
      const updated: DragState = { ...current, overIndex: nextIndex };
      dragRef.current = updated;
      setDragState(updated);
    }
  };

  const handleDragPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const current = dragRef.current;
    if (!current) return;
    event.stopPropagation();
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore synthetic events.
    }
    dragRef.current = null;
    setDragState(null);
    if (current.fromIndex !== current.overIndex && onReorderRows) {
      const nextIds = reorderIds(
        rows.map((r) => r.id),
        current.fromIndex,
        current.overIndex,
      );
      void onReorderRows(nextIds);
    }
  };

  const handleDragKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    row: QuotaPoolMatrixRow,
    index: number,
  ) => {
    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      handleStepMove(row.id, index, "up");
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      handleStepMove(row.id, index, "down");
    }
  };

  const resolvedTitle =
    title === undefined
      ? kind === "routes"
        ? tr("shared.quota.matrix.routesTitle", "多路线顺序池")
        : tr("shared.quota.matrix.accountsTitle", "账号顺序池")
      : title;

  const countLabel =
    kind === "routes"
      ? tr("shared.quota.matrix.countRoutes", "{count} 条路线", { count: rows.length })
      : tr("shared.quota.matrix.countAccounts", "{count} 个账号", { count: rows.length });

  const resolvedEmptyText =
    emptyText ??
    (kind === "routes"
      ? tr("shared.quota.matrix.emptyRoutes", "尚未配置可用路线")
      : tr("shared.quota.matrix.emptyAccounts", "尚未添加官方账号"));

  const showEnabledCol = Boolean(onToggleEnabled);

  return (
    <section
      className={`sp-qmatrix sp-qmatrix--${kind}${dragState ? " is-reordering" : ""}${className ? ` ${className}` : ""}`}
      data-qmatrix-kind={kind}
    >
      <header className="sp-qmatrix-head">
        <div className="sp-qmatrix-head-main">
          <div className="sp-qmatrix-title-row">
            {resolvedTitle ? <h3 className="sp-qmatrix-title">{resolvedTitle}</h3> : null}
            {strategyLabel && <span className="sp-qmatrix-strategy">{strategyLabel}</span>}
            <span className="sp-qmatrix-count sp-mono">{countLabel}</span>
          </div>
          {subtitle && <div className="sp-qmatrix-subtitle">{subtitle}</div>}
        </div>
        <div className="sp-qmatrix-head-actions">
          {headerActions}
          {onRefreshAll && canRefreshAll && (
            <QuotaRefreshButton
              refreshing={refreshingAll}
              disabled={refreshAllDisabled || mutating || rows.length === 0}
              label={refreshAllLabel ?? tr("shared.quota.refreshAll", "刷新全部额度")}
              title={refreshAllDisabledReason}
              dataAction="quota-matrix-refresh-all"
              onRefresh={onRefreshAll}
            />
          )}
        </div>
      </header>

      {poolNotice && (
        <Notice
          tone={poolNotice.tone}
          title={poolNotice.title}
          text={
            <>
              <span>{poolNotice.text}</span>
              {earliestResetLabel && (
                <span className="sp-qmatrix-notice-reset sp-mono">
                  {" · "}
                  {tr("shared.quota.matrix.earliestReset", "最早窗口重置：{time}", {
                    time: earliestResetLabel,
                  })}
                </span>
              )}
            </>
          }
          actions={poolNotice.action}
          className="sp-qmatrix-notice"
        />
      )}

      {loading && rows.length === 0 ? (
        <div className="sp-qmatrix-loading" aria-busy="true">
          <div className="sp-qmatrix-skeleton" />
          <div className="sp-qmatrix-skeleton" />
        </div>
      ) : rows.length === 0 ? (
        emptyState ? (
          <div className="sp-qmatrix-empty">{emptyState}</div>
        ) : (
          <EmptyState inline text={resolvedEmptyText} className="sp-qmatrix-empty" />
        )
      ) : (
        <div className="sp-qmatrix-table" ref={listRef} role="list">
          <div className={`sp-qmatrix-cols${showEnabledCol ? " has-enabled" : ""}`} aria-hidden="true">
            <span>{tr("shared.quota.matrix.colPriority", "顺序")}</span>
            <span>{tr("shared.quota.matrix.colTarget", "成员")}</span>
            <span>{tr("shared.quota.matrix.colQuota", "实时额度")}</span>
            {showEnabledCol && <span>{tr("shared.quota.matrix.colEnabled", "参与池")}</span>}
            <span className="sp-qmatrix-col-actions">
              {tr("shared.quota.matrix.colActions", "操作")}
            </span>
          </div>

          {rows.map((row, index) => {
            const isBusy = mutating || busyRowId === row.id;
            const isDragging = dragState?.rowId === row.id;
            const dropPosition =
              dragState && dragState.rowId !== row.id && dragState.overIndex === index
                ? dragState.fromIndex < index
                  ? "after"
                  : "before"
                : undefined;

            const editorNode = renderRowEditor ? renderRowEditor(row, index) : null;
            const customActionsNode = renderRowActions ? renderRowActions(row, index) : null;
            const footerNode = renderRowFooter ? renderRowFooter(row, index) : null;

            return (
              <div
                key={row.id}
                role="listitem"
                className={[
                  "sp-qmatrix-row",
                  showEnabledCol ? "has-enabled" : "",
                  row.isActive ? "is-active" : "",
                  row.selected ? "is-selected" : "",
                  !row.enabled ? "is-disabled" : "",
                  row.expanded ? "is-expanded" : "",
                  isDragging ? "is-dragging" : "",
                  onSelectRow ? "is-selectable" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                data-qmatrix-row-id={row.id}
                data-qmatrix-row-index={index}
                data-drop-position={dropPosition}
                onClick={
                  onSelectRow
                    ? () => {
                        onSelectRow(row.id);
                      }
                    : undefined
                }
              >
                <div className="sp-qmatrix-main">
                  {/* Column 1: Priority + isolated drag handle */}
                  <div className="sp-qmatrix-cell sp-qmatrix-cell--rank">
                    {canDrag && (
                      <button
                        type="button"
                        className="sp-qmatrix-drag-handle"
                        disabled={isBusy}
                        aria-label={tr(
                          "shared.quota.matrix.dragHandle",
                          "拖动调整「{name}」优先级（也可用键盘上下方向键）",
                          { name: row.title },
                        )}
                        title={tr(
                          "shared.quota.matrix.dragHandle",
                          "拖动调整「{name}」优先级（也可用键盘上下方向键）",
                          { name: row.title },
                        )}
                        onClick={(event) => event.stopPropagation()}
                        onPointerDown={(event) => handleDragPointerDown(event, row, index)}
                        onPointerMove={handleDragPointerMove}
                        onPointerUp={handleDragPointerUp}
                        onPointerCancel={cancelDrag}
                        onKeyDown={(event) => handleDragKeyDown(event, row, index)}
                      >
                        <svg viewBox="0 0 12 16" aria-hidden="true">
                          <circle cx="4" cy="4" r="1.15" />
                          <circle cx="8" cy="4" r="1.15" />
                          <circle cx="4" cy="8" r="1.15" />
                          <circle cx="8" cy="8" r="1.15" />
                          <circle cx="4" cy="12" r="1.15" />
                          <circle cx="8" cy="12" r="1.15" />
                        </svg>
                      </button>
                    )}
                    <span
                      className={`sp-qmatrix-rank sp-mono${row.isPrimary || row.rank === 1 ? " is-primary" : ""}${row.isActive ? " is-active" : ""}`}
                    >
                      #{row.rank}
                    </span>
                  </div>

                  {/* Column 2: Member title / custom renderRowTitle */}
                  <div className="sp-qmatrix-cell sp-qmatrix-cell--target">
                    {renderRowTitle ? (
                      renderRowTitle(row, index)
                    ) : (
                      <div className="sp-qmatrix-target-block">
                        <div className="sp-qmatrix-target-head">
                          {row.leadingBadge && (
                            <StatusBadge tone={row.leadingBadge.tone ?? "info"}>{row.leadingBadge.label}</StatusBadge>
                          )}
                          <span className="sp-qmatrix-target-title" title={row.title}>
                            {row.title}
                          </span>
                          {row.isActive && (
                            <StatusBadge tone="ok">
                              {row.activeReason || tr("shared.quota.matrix.activeBadge", "当前生效")}
                            </StatusBadge>
                          )}
                          {row.isPrimary && !row.isActive && (
                            <StatusBadge tone="info">
                              {tr("shared.quota.matrix.primaryBadge", "优先")}
                            </StatusBadge>
                          )}
                          {row.badges?.map((badge, bIdx) => (
                            <StatusBadge key={`${badge.label}-${bIdx}`} tone={badge.tone ?? "idle"}>
                              {badge.label}
                            </StatusBadge>
                          ))}
                        </div>
                        {(row.subtitle || row.metaText) && (
                          <div className="sp-qmatrix-target-sub">
                            {row.subtitle && (
                              <span className="sp-qmatrix-subtitle-text" title={row.subtitle}>
                                {row.subtitle}
                              </span>
                            )}
                            {row.metaText && (
                              <span className="sp-qmatrix-meta-text" title={row.metaText}>
                                {row.metaText}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Column 3: Quota status */}
                  <div className="sp-qmatrix-cell sp-qmatrix-cell--quota">
                    {row.statusOverride && (
                      <StatusBadge tone={row.statusOverride.tone}>
                        {row.statusOverride.label}
                      </StatusBadge>
                    )}
                    <QuotaInlineBadge
                      mode="single"
                      snapshot={row.snapshot}
                      emptyLabel={
                        row.statusOverride
                          ? undefined
                          : tr("shared.quota.state.notQueried", "未查询")
                      }
                      hideWhenEmpty={Boolean(row.statusOverride)}
                      hoverSummaryTitle={row.title}
                      showHoverCard
                    />
                    {row.subscriptionSlot}
                  </div>

                  {/* Column 4: Enable/Disable Switch */}
                  {showEnabledCol && (
                    <div
                      className="sp-qmatrix-cell sp-qmatrix-cell--enabled"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <label className="sp-switch sp-qmatrix-switch" title={row.disabledReason}>
                        <input
                          type="checkbox"
                          role="switch"
                          checked={row.enabled}
                          disabled={isBusy || Boolean(row.disabledReason)}
                          aria-label={tr(
                            "shared.quota.matrix.toggleEnable",
                            "启用或停用「{name}」",
                            { name: row.title },
                          )}
                          onChange={(event) => {
                            if (onToggleEnabled) {
                              void onToggleEnabled(row.id, event.target.checked);
                            }
                          }}
                        />
                      </label>
                    </div>
                  )}

                  {/* Column 5: Actions */}
                  <div
                    className="sp-qmatrix-cell sp-qmatrix-cell--actions"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {canStepMove && (
                      <div className="sp-qmatrix-move-group">
                        <button
                          type="button"
                          className="sp-qmatrix-icon-btn"
                          disabled={isBusy || index === 0}
                          aria-label={tr("shared.quota.matrix.moveUp", "上移优先级")}
                          title={tr("shared.quota.matrix.moveUp", "上移优先级")}
                          data-action="quota-matrix-move-up"
                          onClick={() => handleStepMove(row.id, index, "up")}
                        >
                          <svg viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M4 10l4-4 4 4" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          className="sp-qmatrix-icon-btn"
                          disabled={isBusy || index === rows.length - 1}
                          aria-label={tr("shared.quota.matrix.moveDown", "下移优先级")}
                          title={tr("shared.quota.matrix.moveDown", "下移优先级")}
                          data-action="quota-matrix-move-down"
                          onClick={() => handleStepMove(row.id, index, "down")}
                        >
                          <svg viewBox="0 0 16 16" aria-hidden="true">
                            <path d="M4 6l4 4 4-4" />
                          </svg>
                        </button>
                      </div>
                    )}

                    {onSetPrimary && (!row.isPrimary || index > 0) && (
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={isBusy}
                        data-action="quota-matrix-set-primary"
                        onClick={() => void onSetPrimary(row.id)}
                      >
                        {tr("shared.quota.matrix.setPrimary", "设为优先")}
                      </Button>
                    )}

                    {onRefreshRow && row.canRefresh !== false && (
                      <QuotaRefreshButton
                        iconOnly
                        refreshing={Boolean(row.refreshing)}
                        disabled={isBusy || Boolean(row.refreshDisabledReason)}
                        currentCheckedAt={row.snapshot?.checkedAt ?? null}
                        externalFeedback={row.refreshFeedback ?? null}
                        title={
                          row.refreshDisabledReason ??
                          tr("shared.quota.matrix.refreshRow", "刷新「{name}」额度", {
                            name: row.title,
                          })
                        }
                        dataAction="quota-matrix-refresh-row"
                        onRefresh={() => onRefreshRow(row.id)}
                      />
                    )}

                    {customActionsNode}

                    {onToggleExpandRow && (
                      <button
                        type="button"
                        className={`sp-qmatrix-icon-btn sp-qmatrix-expand-btn${row.expanded ? " is-open" : ""}`}
                        aria-expanded={Boolean(row.expanded)}
                        aria-label={
                          row.expanded
                            ? tr("shared.quota.matrix.collapse", "收起详情")
                            : tr("shared.quota.matrix.expand", "展开详情")
                        }
                        title={
                          row.expanded
                            ? tr("shared.quota.matrix.collapse", "收起详情")
                            : tr("shared.quota.matrix.expand", "展开详情")
                        }
                        data-action="quota-matrix-toggle-expand"
                        onClick={() => onToggleExpandRow(row.id)}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M6 4l4 4-4 4" />
                        </svg>
                      </button>
                    )}

                    {onRemoveRow && (
                      <Button
                        size="small"
                        variant="quiet"
                        disabled={isBusy}
                        data-action="quota-matrix-remove"
                        onClick={() => void onRemoveRow(row.id)}
                      >
                        {tr("shared.quota.matrix.remove", "移除")}
                      </Button>
                    )}
                  </div>
                </div>

                {editorNode && (
                  <div
                    className="sp-qmatrix-editor"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {editorNode}
                  </div>
                )}

                {footerNode && (
                  <div
                    className="sp-qmatrix-row-footer"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {footerNode}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {footer && <footer className="sp-qmatrix-footer">{footer}</footer>}
    </section>
  );
}
