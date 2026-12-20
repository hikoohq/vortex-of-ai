import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export interface CommandMenuItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly subtitle?: ReactNode;
  readonly badge?: ReactNode;
  readonly icon?: ReactNode;
  readonly group?: string;
  readonly disabled?: boolean;
}

export interface CommandMenuPopoverProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  items: readonly CommandMenuItem[];
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onSelect: (item: CommandMenuItem) => void;
  onClose: (restoreFocus?: boolean) => void;
  id?: string;
  loading?: boolean;
  emptyText?: ReactNode;
  header?: ReactNode;
  ariaLabel?: string;
  maxWidth?: number;
  className?: string;
}

function findNextEnabledIndex(
  items: readonly CommandMenuItem[],
  startIndex: number,
  step: 1 | -1,
): number {
  if (items.length === 0) return -1;
  const normalizedStart =
    startIndex >= 0 && startIndex < items.length
      ? startIndex
      : step === 1
        ? -1
        : 0;
  for (let offset = 1; offset <= items.length; offset += 1) {
    const candidate = (normalizedStart + step * offset + items.length) % items.length;
    if (!items[candidate]?.disabled) return candidate;
  }
  return -1;
}

/** 供宿主输入框 onKeyDown 一行委托 ArrowUp/ArrowDown/Enter/Tab/Escape（自动避让 IME 组合输入） */
export function handleCommandMenuKeyDown(
  event: {
    key: string;
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    nativeEvent?: { isComposing?: boolean; keyCode?: number };
    preventDefault: () => void;
  },
  options: {
    open: boolean;
    loading?: boolean;
    items: readonly CommandMenuItem[];
    activeIndex: number;
    onActiveIndexChange: (index: number) => void;
    onSelect: (item: CommandMenuItem) => void;
    onClose: () => void;
  },
): boolean {
  if (!options.open) return false;
  if (
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229
  ) {
    return false;
  }

  if (event.key === "Escape") {
    event.preventDefault();
    options.onClose();
    return true;
  }
  if (options.loading) return false;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    const next = findNextEnabledIndex(options.items, options.activeIndex, 1);
    if (next >= 0) options.onActiveIndexChange(next);
    return true;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    const next = findNextEnabledIndex(options.items, options.activeIndex, -1);
    if (next >= 0) options.onActiveIndexChange(next);
    return true;
  }
  if (event.key === "Tab" && event.shiftKey) return false;
  if (event.key === "Enter" || event.key === "Tab") {
    const active = options.items[options.activeIndex];
    const target = active && !active.disabled
      ? active
      : options.items.find((item) => !item.disabled);
    if (!target) return false;
    event.preventDefault();
    options.onSelect(target);
    return true;
  }
  return false;
}

export function CommandMenuPopover({
  open,
  anchorEl,
  items,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  onClose,
  id,
  loading = false,
  emptyText,
  header,
  ariaLabel,
  maxWidth = 420,
  className = "",
}: CommandMenuPopoverProps) {
  useUiLocale();
  const baseId = useId();
  const listId = id ?? baseId;
  const itemRefs = useRef(new Map<number, HTMLButtonElement>());
  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLElement, HTMLDivElement>(
    open && Boolean(anchorEl),
    onClose,
    { placement: "top", align: "start", offset: 6, matchWidth: true, maxWidth },
  );

  anchorRef.current = anchorEl;

  useLayoutEffect(() => {
    anchorRef.current = anchorEl;
    if (open && anchorEl) place();
  }, [open, anchorEl, items.length, loading, place, anchorRef]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    itemRefs.current.get(activeIndex)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex]);

  if (!open || !anchorEl) return null;

  const resolvedAriaLabel = ariaLabel ?? tr("shared.commandMenu.label", "命令与成员选择");
  const resolvedEmpty = emptyText ?? tr("shared.commandMenu.empty", "没有匹配项");

  let lastGroup: string | undefined;

  return (
    <PopoverPortal>
      <div
        ref={popoverRef}
        id={listId}
        className={`paper-popover sp-cmd-menu${className ? ` ${className}` : ""}`}
        data-command-menu-popover="true"
        role="listbox"
        aria-label={resolvedAriaLabel}
        onMouseDown={(event) => {
          event.preventDefault();
        }}
      >
        {header && <div className="sp-cmd-menu-header">{header}</div>}
        <div className="sp-cmd-menu-list">
          {loading ? (
            <div className="sp-cmd-menu-loading" role="status" aria-busy="true">
              <span className="sp-skeleton-line is-mid" />
              <span className="sp-skeleton-line is-short" />
            </div>
          ) : items.length === 0 ? (
            <div className="sp-cmd-menu-empty">{resolvedEmpty}</div>
          ) : (
            items.map((item, idx) => {
              const showGroup = Boolean(item.group && item.group !== lastGroup);
              if (item.group) lastGroup = item.group;
              const isActive = idx === activeIndex && !item.disabled;
              return (
                <div key={item.id} className="sp-cmd-menu-entry">
                  {showGroup && (
                    <div className="sp-cmd-menu-group" role="presentation">
                      {item.group}
                    </div>
                  )}
                  <button
                    ref={(el) => {
                      if (el) itemRefs.current.set(idx, el);
                      else itemRefs.current.delete(idx);
                    }}
                    id={`${listId}-opt-${idx}`}
                    type="button"
                    tabIndex={-1}
                    role="option"
                    aria-selected={isActive}
                    aria-disabled={item.disabled || undefined}
                    disabled={item.disabled}
                    className={`sp-cmd-menu-item${isActive ? " is-active" : ""}`}
                    data-command-item-id={item.id}
                    onMouseEnter={() => {
                      if (!item.disabled && activeIndex !== idx) onActiveIndexChange(idx);
                    }}
                    onClick={() => {
                      if (!item.disabled) onSelect(item);
                    }}
                  >
                    {item.icon && <span className="sp-cmd-menu-icon" aria-hidden="true">{item.icon}</span>}
                    <span className="sp-cmd-menu-body">
                      <span className="sp-cmd-menu-label">{item.label}</span>
                      {item.subtitle && <span className="sp-cmd-menu-subtitle">{item.subtitle}</span>}
                    </span>
                    {item.badge && <span className="sp-cmd-menu-badge">{item.badge}</span>}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </PopoverPortal>
  );
}
