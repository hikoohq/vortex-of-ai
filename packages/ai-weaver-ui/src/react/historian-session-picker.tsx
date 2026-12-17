import { memo, useId, useMemo, useState } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { Button, Notice, StatusBadge } from "./controls.js";
import { Select, type SelectOptionItem } from "./inputs.js";
import { formatTargetDisplayLabel, resolveReadableName } from "./readable-label.js";

export interface HistorianSessionPickerItem {
  id: string;
  title: string;
  sourceKind?: string;
  sourceLabel?: string;
  workspaceId?: string;
  workspaceName?: string;
  targetId?: string;
  /** Optional human-readable AI engine label (falls back to formatted target display label). */
  targetLabel?: string;
  updatedAt?: string;
  subtitle?: string;
}

export interface HistorianSessionPickerFilter {
  query: string;
  sourceKind: string;
  workspaceId: string;
  targetId: string;
}

/** Pure client-side filter helper for `<HistorianSessionPicker />`. */
export function filterHistorianSessionPickerItems<T extends HistorianSessionPickerItem>(
  items: readonly T[],
  filter: HistorianSessionPickerFilter,
): T[] {
  const q = filter.query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter.sourceKind && item.sourceKind !== filter.sourceKind) return false;
    if (filter.workspaceId && item.workspaceId !== filter.workspaceId) return false;
    if (filter.targetId && item.targetId !== filter.targetId) return false;
    if (!q) return true;
    const hay = [
      item.title,
      item.subtitle,
      item.sourceLabel,
      item.sourceKind,
      item.workspaceName,
      item.workspaceId,
      item.targetId,
      item.id,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });
}

export interface HistorianSessionPickerProps {
  items: readonly HistorianSessionPickerItem[];
  selectedIds: ReadonlySet<string> | readonly string[];
  onToggle: (id: string) => void;
  onClear: () => void;
  maxSelect?: number;
  loading?: boolean;
  error?: string | null;
  emptyText?: string;
  disabled?: boolean;
  formatTime?: (iso?: string) => string;
  /** Optional resolver mapping a targetId to a human-readable AI engine label. */
  resolveTargetLabel?: (targetId: string) => string | undefined;
  onRefresh?: () => void;
  className?: string;
}

/**
 * Pure controlled multi-session selector shared by standalone Echoes knowledge
 * distillation and Written Historian drawer (#7). Zero RPC / zero host coupling.
 */
export const HistorianSessionPicker = memo(function HistorianSessionPicker({
  items,
  selectedIds,
  onToggle,
  onClear,
  maxSelect = 20,
  loading = false,
  error = null,
  emptyText,
  disabled = false,
  formatTime,
  resolveTargetLabel,
  onRefresh,
  className = "",
}: HistorianSessionPickerProps) {
  const locale = useUiLocale();
  const idPrefix = useId();
  const [query, setQuery] = useState("");
  const [sourceKind, setSourceKind] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [targetId, setTargetId] = useState("");

  const selectedSet = useMemo(
    () => (selectedIds instanceof Set ? selectedIds : new Set(selectedIds)),
    [selectedIds],
  );
  const selectedCount = selectedSet.size;
  const atLimit = selectedCount >= maxSelect;

  const sourceOptions = useMemo<SelectOptionItem[]>(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      if (item.sourceKind) map.set(item.sourceKind, item.sourceLabel || item.sourceKind);
    }
    if (map.size <= 1) return [];
    return [
      { value: "", label: tr("shared.sessionPicker.allSources", "全部来源") },
      ...[...map.entries()].map(([value, label]) => ({ value, label })),
    ];
  }, [items, locale]);

  const workspaceOptions = useMemo<SelectOptionItem[]>(() => {
    const map = new Map<string, string>();
    const fallbackWorkspace = tr("shared.sessionPicker.unnamedWorkspace", "未命名工作区");
    for (const item of items) {
      if (item.workspaceId) {
        map.set(item.workspaceId, resolveReadableName(item.workspaceName, fallbackWorkspace));
      }
    }
    if (map.size === 0) return [];
    return [
      { value: "", label: tr("shared.sessionPicker.allWorkspaces", "全部工作区") },
      ...[...map.entries()]
        .sort((a, b) => a[1].localeCompare(b[1], "zh-CN"))
        .map(([value, label]) => ({ value, label })),
    ];
  }, [items, locale]);

  const targetOptions = useMemo<SelectOptionItem[]>(() => {
    const map = new Map<string, string>();
    const fallbackTarget = tr("shared.sessionPicker.unknownTarget", "未知引擎");
    for (const item of items) {
      if (!item.targetId) continue;
      if (!map.has(item.targetId) || item.targetLabel) {
        map.set(
          item.targetId,
          formatTargetDisplayLabel(
            item.targetId,
            item.targetLabel ?? resolveTargetLabel?.(item.targetId),
            fallbackTarget,
          ),
        );
      }
    }
    if (map.size <= 1) return [];
    return [
      { value: "", label: tr("shared.sessionPicker.allTargets", "全部引擎") },
      ...[...map.entries()]
        .sort((a, b) => a[1].localeCompare(b[1], "zh-CN"))
        .map(([value, label]) => ({ value, label })),
    ];
  }, [items, locale, resolveTargetLabel]);

  const filtered = useMemo(
    () => filterHistorianSessionPickerItems(items, { query, sourceKind, workspaceId, targetId }),
    [items, query, sourceKind, targetId, workspaceId],
  );

  const hasFilters = Boolean(query.trim() || sourceKind || workspaceId || targetId);

  return (
    <div
      className={`sp-session-picker${className ? ` ${className}` : ""}`}
      data-session-picker="true"
      data-historian-session-picker="true"
    >
      <div className="sp-session-picker-head">
        <div className="sp-session-picker-status">
          <span className="sp-session-picker-count">
            {tr("shared.sessionPicker.selectedCount", "已选 {count} / {max} 条会话", {
              count: selectedCount,
              max: maxSelect,
            })}
          </span>
          {atLimit && (
            <StatusBadge tone="waiting" plain>
              {tr("shared.sessionPicker.limitReached", "已达上限")}
            </StatusBadge>
          )}
        </div>
        <div className="sp-session-picker-head-actions">
          {selectedCount > 0 && (
            <Button size="small" variant="quiet" disabled={disabled} onClick={onClear}>
              {tr("shared.sessionPicker.clear", "清空已选")}
            </Button>
          )}
          {onRefresh && (
            <Button size="small" variant="quiet" busy={loading} disabled={disabled} onClick={onRefresh}>
              {tr("shared.sessionPicker.refresh", "刷新")}
            </Button>
          )}
        </div>
      </div>

      <div className="sp-session-picker-filters">
        <input
          id={`${idPrefix}-search`}
          type="search"
          className="sp-input sp-session-picker-search"
          value={query}
          disabled={disabled}
          placeholder={tr("shared.sessionPicker.searchPh", "搜索会话标题、工作区或引擎…")}
          aria-label={tr("shared.sessionPicker.searchPh", "搜索会话标题、工作区或引擎…")}
          onChange={(e) => setQuery(e.target.value)}
        />
        {sourceOptions.length > 0 && (
          <div className="sp-session-picker-select">
            <Select
              ariaLabel={tr("shared.sessionPicker.sourceAria", "按来源筛选")}
              options={sourceOptions}
              value={sourceKind}
              disabled={disabled}
              onChange={setSourceKind}
            />
          </div>
        )}
        {workspaceOptions.length > 0 && (
          <div className="sp-session-picker-select">
            <Select
              ariaLabel={tr("shared.sessionPicker.workspaceAria", "按工作区筛选")}
              options={workspaceOptions}
              value={workspaceId}
              disabled={disabled}
              onChange={setWorkspaceId}
            />
          </div>
        )}
        {targetOptions.length > 0 && (
          <div className="sp-session-picker-select">
            <Select
              ariaLabel={tr("shared.sessionPicker.targetAria", "按引擎筛选")}
              options={targetOptions}
              value={targetId}
              disabled={disabled}
              onChange={setTargetId}
            />
          </div>
        )}
      </div>

      {error && <Notice tone="error" text={error} />}

      <div
        className="sp-session-picker-list"
        role="group"
        aria-label={tr("shared.sessionPicker.listAria", "可选历史会话列表")}
      >
        {loading && items.length === 0 ? (
          <div className="sp-session-picker-empty">
            {tr("shared.sessionPicker.loading", "正在加载历史会话列表…")}
          </div>
        ) : filtered.length === 0 ? (
          <div className="sp-session-picker-empty">
            <span>
              {hasFilters
                ? tr("shared.sessionPicker.noMatches", "当前筛选条件下没有匹配的会话。")
                : (emptyText ?? tr("shared.sessionPicker.empty", "暂无可选的历史会话记录。"))}
            </span>
            {hasFilters && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => {
                  setQuery("");
                  setSourceKind("");
                  setWorkspaceId("");
                  setTargetId("");
                }}
              >
                {tr("shared.filter.reset", "重置筛选")}
              </Button>
            )}
          </div>
        ) : (
          filtered.map((item) => {
            const checked = selectedSet.has(item.id);
            const rowDisabled = disabled || (!checked && atLimit);
            const timeText = item.updatedAt ? (formatTime ? formatTime(item.updatedAt) : item.updatedAt) : "";
            return (
              <label
                key={item.id}
                className={`sp-session-picker-row${checked ? " is-selected" : ""}${rowDisabled ? " is-disabled" : ""}`}
                data-picker-session-id={item.id}
              >
                <input
                  type="checkbox"
                  className="sp-session-picker-checkbox"
                  checked={checked}
                  disabled={rowDisabled}
                  onChange={() => onToggle(item.id)}
                />
                <span className="sp-session-picker-main">
                  <span className="sp-session-picker-row-top">
                    <span className="sp-session-picker-title" title={item.title}>
                      {item.title}
                    </span>
                    {timeText && <span className="sp-session-picker-time">{timeText}</span>}
                  </span>
                  <span className="sp-session-picker-meta">
                    {(item.sourceLabel || item.sourceKind) && (
                      <span className="sp-session-picker-tag">{item.sourceLabel || item.sourceKind}</span>
                    )}
                    {item.targetId && (
                      <span className="sp-session-picker-tag" title={item.targetId}>
                        {formatTargetDisplayLabel(
                          item.targetId,
                          item.targetLabel ?? resolveTargetLabel?.(item.targetId),
                          tr("shared.sessionPicker.unknownTarget", "未知引擎"),
                        )}
                      </span>
                    )}
                    {item.workspaceName && (
                      <span className="sp-session-picker-tag" title={item.workspaceName}>
                        {item.workspaceName}
                      </span>
                    )}
                    {item.subtitle && (
                      <span className="sp-session-picker-sub" title={item.subtitle}>
                        {item.subtitle}
                      </span>
                    )}
                  </span>
                </span>
              </label>
            );
          })
        )}
      </div>
    </div>
  );
});
