import { useId, useState, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiLocale, useViewportTier } from "./bridge.js";
import { CardDensityToggle } from "./card-density.js";
import { SearchInput } from "./inputs.js";
import { useListDetailMode, type ListDetailMode } from "./layout.js";
import { PaperSelect, type PaperSelectOption } from "./paper-select.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";
import { PaperSegmented } from "./sliding-indicator.js";
import {
  countActiveFilters,
  hasActiveFilters,
  planFilterBar,
  resetFilterState,
  setFilterQuery,
  setFilterSort,
  setFilterValues,
  toggleFilterValue,
  type CardDensity,
  type FilterState,
} from "./workbench-model.js";

export interface FilterField {
  id: string;
  label: string;
  options: readonly PaperSelectOption[];
  multiple?: boolean;
  /** Eligible for the split header's quick chips. */
  quick?: boolean;
  /** Keep field metadata for active-filter chips without rendering a duplicate toolbar dropdown/chip control. */
  hidden?: boolean;
}

export interface FilterSortOption {
  value: string;
  label: string;
}

export interface FilterBarProps {
  state: FilterState;
  onChange: (next: FilterState) => void;
  fields?: readonly FilterField[];
  sorts?: readonly FilterSortOption[];
  /** Defaults to the nearest `ListDetailLayout` mode, else `split`. */
  mode?: ListDetailMode;
  /** Split header: how many quick fields show as chips. Default 1. */
  quickLimit?: number;
  searchPlaceholder?: string;
  /** Shown beside the active-filter summary in the wide header. */
  resultCount?: number;
  /** Extra controls at the end of the wide header row. */
  actions?: ReactNode;
  /** Shows the 简略 / 详情 switch when both are given. */
  density?: CardDensity;
  onDensityChange?: (density: CardDensity) => void;
  className?: string;
}

const FILTER_ICON = (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M4.5 6.5h15M7.5 12h9M10.5 17.5h3" />
  </svg>
);

function optionLabel(field: FilterField | undefined, value: string) {
  return field?.options.find((option) => option.value === value)?.label ?? value;
}

/**
 * Adaptive list header. Split: search, one row of quick chips and a 「筛选」
 * button (badge = hidden selections) opening a compact panel. List: search,
 * every field as a paper dropdown, sort, active summary and 重置筛选. The state
 * is owned by the page, so switching views never loses a choice.
 */
export function FilterBar({
  state,
  onChange,
  fields = [],
  sorts = [],
  mode: modeProp,
  quickLimit = 1,
  searchPlaceholder,
  resultCount,
  actions,
  density,
  onDensityChange,
  className = "",
}: FilterBarProps) {
  useUiLocale();
  const tier = useViewportTier();
  const contextMode = useListDetailMode();
  const mode = modeProp ?? contextMode ?? "split";
  const wide = mode === "list" && tier !== "mobile";
  const visibleFields = fields.filter((field) => !field.hidden);
  const plan = planFilterBar(wide ? "list" : "split", visibleFields, state, quickLimit);
  const byId = new Map(fields.map((field) => [field.id, field]));
  const active = countActiveFilters(state);
  const [panelOpen, setPanelOpen] = useState(false);
  const panelId = useId();
  const close = (restore: boolean) => {
    setPanelOpen(false);
    if (restore) anchorRef.current?.focus();
  };
  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(panelOpen, close, {
    align: "end",
    matchWidth: false,
  });

  const search = (
    <SearchInput
      className="paper-filterbar-search"
      value={state.query}
      placeholder={searchPlaceholder}
      label={tr("shared.filter.query", "搜索")}
      onChange={(query) => onChange(setFilterQuery(state, query))}
    />
  );

  const densityToggle = density && onDensityChange && (
    <CardDensityToggle value={density} onChange={onDensityChange} />
  );

  const chips = (field: FilterField, withAll: boolean) => {
    const selected = state.values[field.id] ?? [];
    if (!field.multiple && withAll) {
      const currentValue = selected[0] ?? "";
      return (
        <PaperSegmented
          size="small"
          role="group"
          overflow="wrap"
          deselectable
          ariaLabel={field.label}
          value={currentValue}
          options={[
            { value: "", label: tr("shared.filter.all", "全部") },
            ...field.options
              .filter((option) => option.value !== "")
              .map((option) => ({
                value: option.value,
                label: option.label,
                count: option.count,
                disabled: option.disabled,
              })),
          ]}
          onChange={(next) =>
            onChange(
              next === ""
                ? setFilterValues(state, field.id, [])
                : toggleFilterValue(state, field.id, next, false),
            )
          }
        />
      );
    }
    return (
      <div className="paper-chips" role="group" aria-label={field.label}>
        {withAll && (
          <button
            type="button"
            className="paper-chip"
            aria-pressed={selected.length === 0}
            onClick={() => onChange(setFilterValues(state, field.id, []))}
          >
            {tr("shared.filter.all", "全部")}
          </button>
        )}
        {field.options.map((option) => (
          <button
            key={option.value}
            type="button"
            className="paper-chip"
            aria-pressed={selected.includes(option.value)}
            disabled={option.disabled}
            onClick={() => onChange(toggleFilterValue(state, field.id, option.value, field.multiple ?? false))}
          >
            {option.label}
            {option.count !== undefined && <span className="paper-chip-count">{option.count}</span>}
          </button>
        ))}
      </div>
    );
  };

  const summary = wide && hasActiveFilters(state) && (
    <div className="paper-filterbar-summary" aria-live="polite">
      <ul className="paper-filterbar-active">
        {state.query.trim() && (
          <li>
            <button
              type="button"
              className="paper-chip paper-chip--removable"
              aria-label={tr("shared.filter.remove", "移除 {label}", { label: state.query })}
              onClick={() => onChange(setFilterQuery(state, ""))}
            >
              “{state.query.trim()}”<span aria-hidden="true">×</span>
            </button>
          </li>
        )}
        {Object.entries(state.values).flatMap(([fieldId, values]) =>
          values.map((value) => {
            const field = byId.get(fieldId);
            const text = `${field?.label ?? fieldId}${tr("shared.transcript.separator", "：")}${optionLabel(field, value)}`;
            return (
              <li key={`${fieldId}:${value}`}>
                <button
                  type="button"
                  className="paper-chip paper-chip--removable"
                  aria-label={tr("shared.filter.remove", "移除 {label}", { label: text })}
                  onClick={() => onChange(toggleFilterValue(state, fieldId, value))}
                >
                  {text}<span aria-hidden="true">×</span>
                </button>
              </li>
            );
          }),
        )}
      </ul>
      {resultCount !== undefined && (
        <span className="paper-filterbar-count">
          {tr("shared.filter.results", "{count} 项结果", { count: resultCount })}
        </span>
      )}
      <button type="button" className="paper-filterbar-reset" onClick={() => onChange(resetFilterState(state))}>
        {tr("shared.filter.reset", "重置筛选")}
      </button>
    </div>
  );

  if (wide) {
    return (
      <div className={`paper-filterbar${className ? ` ${className}` : ""}`} data-mode="list">
        <div className="paper-filterbar-row">
          {search}
          <div className="paper-filterbar-fields">
            {visibleFields.map((field) => (
              <PaperSelect
                key={field.id}
                size="small"
                label={field.label}
                options={field.options}
                values={state.values[field.id] ?? []}
                multiple={field.multiple}
                onChange={(values) => onChange(setFilterValues(state, field.id, values))}
              />
            ))}
          </div>
          {(sorts.length > 0 || densityToggle || actions) && (
            <div className="paper-filterbar-tail">
              {sorts.length > 0 && (
                <PaperSelect
                  size="small"
                  className="paper-filterbar-sort"
                  align="end"
                  label={tr("shared.filter.sort", "排序")}
                  options={sorts}
                  values={[state.sort ?? sorts[0].value]}
                  allowEmpty={false}
                  onChange={(values) => onChange(setFilterSort(state, values[0]))}
                />
              )}
              {densityToggle}
              {actions && <div className="paper-filterbar-actions">{actions}</div>}
            </div>
          )}
        </div>
        {summary}
      </div>
    );
  }

  const quick = plan.inline.map((id) => byId.get(id)).filter((field): field is FilterField => Boolean(field));
  const tucked = plan.tucked.map((id) => byId.get(id)).filter((field): field is FilterField => Boolean(field));
  const showPanel = tucked.length > 0 || sorts.length > 0;

  return (
    <div className={`paper-filterbar${className ? ` ${className}` : ""}`} data-mode="split">
      <div className="paper-filterbar-row">
        {search}
        {densityToggle}
        {showPanel && (
          <button
            ref={anchorRef}
            type="button"
            className="paper-filterbar-toggle"
            aria-haspopup="dialog"
            aria-expanded={panelOpen}
            aria-controls={panelOpen ? panelId : undefined}
            aria-label={`${tr("shared.filter.label", "筛选")}${active ? ` · ${tr("shared.filter.selected", "已选 {count}", { count: active })}` : ""}`}
            onClick={() => setPanelOpen((open) => !open)}
          >
            {FILTER_ICON}
            {plan.hiddenCount > 0 && <span className="paper-filterbar-badge">{plan.hiddenCount}</span>}
          </button>
        )}
      </div>
      {quick.map((field) => (
        <div className="paper-filterbar-quick" key={field.id}>{chips(field, true)}</div>
      ))}
      {panelOpen && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            id={panelId}
            className="paper-popover paper-filterbar-panel"
            role="dialog"
            aria-label={tr("shared.filter.panel", "筛选与排序")}
          >
            {tucked.map((field) => (
              <section className="paper-filterbar-group" key={field.id}>
                <h3>{field.label}</h3>
                {chips(field, false)}
              </section>
            ))}
            {sorts.length > 0 && (
              <section className="paper-filterbar-group">
                <h3>{tr("shared.filter.sort", "排序")}</h3>
                <PaperSegmented
                  size="small"
                  role="radiogroup"
                  overflow="wrap"
                  ariaLabel={tr("shared.filter.sort", "排序")}
                  options={sorts.map((sort) => ({ value: sort.value, label: sort.label }))}
                  value={state.sort ?? sorts[0].value}
                  onChange={(next) => onChange(setFilterSort(state, next))}
                />
              </section>
            )}
            <div className="paper-filterbar-panel-foot">
              <button
                type="button"
                className="paper-filterbar-reset"
                disabled={!hasActiveFilters(state)}
                onClick={() => onChange(resetFilterState(state))}
              >
                {tr("shared.filter.reset", "重置筛选")}
              </button>
            </div>
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}
