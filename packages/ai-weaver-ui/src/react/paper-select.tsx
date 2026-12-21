import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { moveDialogFocusFromAnchor } from "./dialog-stack.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export interface PaperSelectOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
  count?: number;
  disabled?: boolean;
}

export interface PaperSelectProps {
  /** Field name, shown before the choice and used as the accessible name. */
  label: string;
  options: readonly PaperSelectOption[];
  values: readonly string[];
  onChange: (values: string[]) => void;
  multiple?: boolean;
  /** Single select: offer an empty 「全部」 choice. Default true. */
  allowEmpty?: boolean;
  placeholder?: string;
  size?: "default" | "small";
  /** Full-width form field presentation matching `.sp-input`. */
  block?: boolean;
  /** Show an inline filter box inside the dropdown (auto-enabled by `<Select>` at >=8 options). */
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  /** Hide the field name in the trigger (it stays the accessible name). */
  hideLabel?: boolean;
  align?: "start" | "end";
  disabled?: boolean;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  id?: string;
  className?: string;
}

const CHEVRON = (
  <svg className="paper-select-chevron" viewBox="0 0 24 24" aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const SEARCH_ICON = (
  <svg className="paper-select-search-icon" viewBox="0 0 24 24" aria-hidden="true">
    <circle cx="10.8" cy="10.8" r="6.3" />
    <path d="m15.4 15.4 4.2 4.2" />
  </svg>
);

export function filterPaperSelectOptions(
  options: readonly PaperSelectOption[],
  query: string,
): PaperSelectOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...options];
  return options.filter((opt) =>
    `${opt.label} ${opt.value} ${opt.description ?? ""} ${opt.group ?? ""}`.toLowerCase().includes(needle),
  );
}

/** Paper-and-ink dropdown (single or multi) replacing native `<select>`. */
export function PaperSelect({
  label,
  options,
  values,
  onChange,
  multiple = false,
  allowEmpty = true,
  placeholder,
  size = "default",
  block = false,
  searchable = false,
  searchPlaceholder,
  emptyText,
  hideLabel = false,
  align = "start",
  disabled = false,
  ariaInvalid,
  ariaDescribedBy,
  id,
  className = "",
}: PaperSelectProps) {
  useUiLocale();
  const baseId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const close = (restore: boolean) => {
    setOpen(false);
    setQuery("");
    if (restore) anchorRef.current?.focus();
  };
  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    open,
    close,
    { align, matchWidth: true },
  );

  const emptyLabel = placeholder ?? tr("shared.filter.all", "全部");
  const hasExplicitEmpty = useMemo(
    () => options.some((option) => option.value === ""),
    [options],
  );
  const hasNonEmptyValue = useMemo(
    () => values.some((value) => value !== ""),
    [values],
  );
  const allEntries: PaperSelectOption[] = useMemo(
    () =>
      options.length === 0
        ? !multiple && allowEmpty && hasNonEmptyValue
          ? [{ value: "", label: emptyLabel }]
          : []
        : !multiple && allowEmpty && !hasExplicitEmpty
          ? [{ value: "", label: emptyLabel }, ...options]
          : [...options],
    [multiple, allowEmpty, hasExplicitEmpty, hasNonEmptyValue, emptyLabel, options],
  );

  const entries = useMemo(
    () => (searchable ? filterPaperSelectOptions(allEntries, query) : allEntries),
    [searchable, allEntries, query],
  );

  const chosen = useMemo(
    () => options.filter((option) => values.includes(option.value)),
    [options, values],
  );
  const isPlaceholder = !chosen.length;
  const display = !chosen.length
    ? emptyLabel
    : chosen.length === 1
      ? chosen[0].label
      : tr("shared.filter.selected", "已选 {count}", { count: chosen.length });

  const isSelected = (value: string) => {
    if (value === "" && !hasExplicitEmpty) return values.length === 0 || values.includes("");
    return values.includes(value);
  };

  const activeIndex = entries.length ? Math.min(Math.max(0, active), entries.length - 1) : -1;

  useEffect(() => {
    if (!open) return;
    place();
  }, [open, entries.length, place]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const node = listRef.current?.querySelector<HTMLElement>(`[data-opt-index="${activeIndex}"]`);
    node?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex]);

  const openList = () => {
    if (disabled) return;
    setQuery("");
    const first = allEntries.findIndex((entry) => isSelected(entry.value) && !entry.disabled);
    setActive(first >= 0 ? first : 0);
    setOpen(true);
    requestAnimationFrame(() => {
      if (searchable && searchRef.current) searchRef.current.focus();
      else listRef.current?.focus();
    });
  };

  const choose = (entry: PaperSelectOption | undefined) => {
    if (!entry || entry.disabled) return;
    if (!multiple) {
      if (entry.value === "" && !hasExplicitEmpty) onChange([]);
      else onChange([entry.value]);
      close(true);
      return;
    }
    onChange(
      values.includes(entry.value)
        ? values.filter((value) => value !== entry.value)
        : [...values, entry.value],
    );
  };

  const move = (from: number, step: number) => {
    if (!entries.length) return -1;
    let next = from;
    for (let i = 0; i < entries.length; i += 1) {
      next = (next + step + entries.length) % entries.length;
      if (!entries[next].disabled) return next;
    }
    return from;
  };

  const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (open) {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
        return;
      }
      if (["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(event.key)) {
        onPopoverKey(event);
        return;
      }
    }
    if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
      event.preventDefault();
      openList();
    }
  };

  const onPopoverKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const inSearch = event.target === searchRef.current;
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive((idx) => move(idx, 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive((idx) => move(idx, -1));
    } else if (event.key === "Home" && !inSearch) {
      event.preventDefault();
      setActive(move(-1, 1));
    } else if (event.key === "End" && !inSearch) {
      event.preventDefault();
      setActive(move(entries.length, -1));
    } else if (event.key === "Enter" || (event.key === " " && !inSearch)) {
      if (activeIndex >= 0) {
        event.preventDefault();
        choose(entries[activeIndex]);
      }
    } else if (event.key === "Tab") {
      setOpen(false);
      setQuery("");
      if (moveDialogFocusFromAnchor(anchorRef.current, event.shiftKey)) {
        event.preventDefault();
      }
    }
  };

  const classes = ["paper-select"];
  if (size === "small") classes.push("paper-select--small");
  if (block) classes.push("paper-select--block");
  if (isPlaceholder) classes.push("is-placeholder");
  // Filter bar optional chips highlight when active; form field selects stay calm.
  if (!block && chosen.length && (multiple || allowEmpty)) classes.push("has-value");
  if (className) classes.push(className);

  const searchHint = searchPlaceholder ?? tr("shared.select.search", "搜索选项…");

  return (
    <div className={classes.join(" ")}>
      <button
        ref={anchorRef}
        id={id}
        type="button"
        className="paper-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${baseId}-list` : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
        aria-label={`${label}: ${display}`}
        aria-invalid={ariaInvalid ? "true" : undefined}
        aria-describedby={ariaDescribedBy}
        disabled={disabled}
        onClick={() => (open ? close(false) : openList())}
        onKeyDown={onTriggerKey}
      >
        {!hideLabel && <span className="paper-select-label">{label}</span>}
        <span className="paper-select-value" title={display}>{display}</span>
        {CHEVRON}
      </button>
      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            className={`paper-popover paper-select-popover${searchable ? " paper-select-popover--searchable" : ""}`}
            onKeyDown={onPopoverKey}
          >
            {searchable && (
              <div className="paper-select-search">
                {SEARCH_ICON}
                <input
                  ref={searchRef}
                  type="search"
                  className="paper-select-search-input"
                  value={query}
                  placeholder={searchHint}
                  aria-label={searchHint}
                  aria-controls={`${baseId}-list`}
                  aria-activedescendant={activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActive(0);
                  }}
                />
              </div>
            )}
            <div
              ref={listRef}
              id={`${baseId}-list`}
              className="paper-select-list"
              role="listbox"
              tabIndex={searchable ? undefined : -1}
              aria-label={label}
              aria-multiselectable={multiple || undefined}
              aria-activedescendant={activeIndex >= 0 ? `${baseId}-opt-${activeIndex}` : undefined}
            >
              {entries.length === 0 ? (
                <div className="paper-select-empty">
                  {emptyText ??
                    (allEntries.length === 0
                      ? tr("shared.select.empty", "暂无可选项")
                      : tr("shared.select.noMatch", "没有匹配选项"))}
                </div>
              ) : (
                entries.flatMap((entry, index) => {
                  const selected = isSelected(entry.value);
                  const prevGroup = index > 0 ? entries[index - 1]?.group : undefined;
                  const showGroupHeader = Boolean(entry.group && entry.group !== prevGroup);
                  const optionAriaLabel = entry.description ? `${entry.label} · ${entry.description}` : entry.label;
                  const nodes = [];
                  if (showGroupHeader) {
                    nodes.push(
                      <div
                        key={`__grp_${index}_${entry.group}`}
                        className="paper-select-group-header"
                        role="presentation"
                        style={{
                          padding: index === 0 ? "4px var(--sp-space-2) 3px" : "8px var(--sp-space-2) 3px",
                          marginTop: index === 0 ? 0 : "4px",
                          borderTop: index === 0 ? undefined : "1px solid var(--sp-line)",
                          fontSize: "var(--sp-text-data-tiny)",
                          fontWeight: 600,
                          color: "var(--sp-ink-3)",
                          letterSpacing: "0.02em",
                          userSelect: "none",
                        }}
                      >
                        {entry.group}
                      </div>,
                    );
                  }
                  nodes.push(
                    <div
                      key={entry.value || "__empty"}
                      id={`${baseId}-opt-${index}`}
                      data-opt-index={index}
                      role="option"
                      tabIndex={-1}
                      className={`paper-select-option${index === activeIndex ? " is-active" : ""}`}
                      aria-label={optionAriaLabel}
                      aria-selected={selected}
                      aria-disabled={entry.disabled || undefined}
                      onFocus={() => setActive(index)}
                      onPointerEnter={() => setActive(index)}
                      onClick={() => choose(entry)}
                    >
                      <span className="paper-select-check" data-multiple={multiple || undefined} aria-hidden="true" />
                      <span className="paper-select-option-body">
                        <span className="paper-select-option-label">{entry.label}</span>
                        {entry.description && (
                          <span className="paper-select-option-desc">{entry.description}</span>
                        )}
                      </span>
                      {entry.count !== undefined && <span className="paper-select-count">{entry.count}</span>}
                    </div>,
                  );
                  return nodes;
                })
              )}
            </div>
            {multiple && values.length > 0 && (
              <button type="button" className="paper-select-clear" onClick={() => onChange([])}>
                {tr("shared.select.clear", "清除选择")}
              </button>
            )}
          </div>
        </PopoverPortal>
      )}
    </div>
  );
}
