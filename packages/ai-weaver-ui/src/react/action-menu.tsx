import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";

export interface ActionMenuItem {
  id: string;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  hidden?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ActionMenuProps {
  items: readonly ActionMenuItem[];
  ariaLabel: string;
  title?: string;
  /** Custom trigger contents; defaults to the standard horizontal "···" icon. */
  trigger?: ReactNode;
  align?: "start" | "end";
  disabled?: boolean;
  className?: string;
  buttonSize?: "small" | "medium";
  /** Optional notification when the menu popover opens or closes (including unmount). */
  onOpenChange?: (open: boolean) => void;
}

const MORE_ICON = (
  <svg className="sp-more-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <circle cx="5.5" cy="12" r="1.75" />
    <circle cx="12" cy="12" r="1.75" />
    <circle cx="18.5" cy="12" r="1.75" />
  </svg>
);

const CHECK_ICON = (
  <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path
      d="M3.5 8.2 6.6 11.3 12.6 4.8"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Shared portal-anchored overflow "···" menu reusing `PopoverPortal`,
 * `useAnchoredPopover`, and `.sp-menu-*` tokens with full keyboard support.
 */
export function ActionMenu({
  items,
  ariaLabel,
  title,
  trigger,
  align = "end",
  disabled = false,
  className = "",
  buttonSize = "small",
  onOpenChange,
}: ActionMenuProps) {
  const visibleItems = items.filter((item) => !item.hidden);
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const focusTargetRef = useRef<"first" | "last" | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);
  useEffect(() => () => onOpenChangeRef.current?.(false), []);

  // All items can disappear while the menu is open (e.g. they become hidden); close so
  // callers tracking the open state are notified instead of staying suspended.
  useEffect(() => {
    if (open && visibleItems.length === 0) setOpen(false);
  }, [open, visibleItems.length]);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    focusTargetRef.current = null;
    if (restoreFocus) {
      anchorRef.current?.focus();
    }
  }, []);

  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(open, close, {
    align,
    matchWidth: false,
    minWidth: 176,
  });

  useEffect(() => {
    if (!open || visibleItems.length === 0) return;
    const mode = focusTargetRef.current;
    if (!mode) return;
    focusTargetRef.current = null;
    const enabledIndices = visibleItems
      .map((item, idx) => (item.disabled ? -1 : idx))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) return;
    const targetIndex = mode === "last" ? enabledIndices[enabledIndices.length - 1] : enabledIndices[0];
    requestAnimationFrame(() => {
      itemRefs.current[targetIndex]?.focus();
    });
  }, [open, visibleItems]);

  if (visibleItems.length === 0) return null;

  const isIconTrigger = trigger === undefined;
  const triggerClasses = ["sp-button", "sp-action-menu-trigger"];
  if (buttonSize === "small") triggerClasses.push("sp-button--small");
  if (isIconTrigger) triggerClasses.push("sp-button--icon");
  if (className) triggerClasses.push(className);

  const moveFocus = (currentIndex: number, step: 1 | -1 | "first" | "last") => {
    const enabledIndices = visibleItems
      .map((item, idx) => (item.disabled ? -1 : idx))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) return;
    if (step === "first") {
      itemRefs.current[enabledIndices[0]]?.focus();
      return;
    }
    if (step === "last") {
      itemRefs.current[enabledIndices[enabledIndices.length - 1]]?.focus();
      return;
    }
    const pos = enabledIndices.indexOf(currentIndex);
    const nextPos = pos < 0 ? 0 : (pos + step + enabledIndices.length) % enabledIndices.length;
    itemRefs.current[enabledIndices[nextPos]]?.focus();
  };

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusTargetRef.current = "first";
        setOpen(true);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      focusTargetRef.current = "last";
      setOpen(true);
    }
  };

  const onMenuItemKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveFocus(index, 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(index, -1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(index, "first");
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(index, "last");
    } else if (event.key === "Tab") {
      close(false);
    }
  };

  const hasAnyChecked = visibleItems.some((item) => item.checked !== undefined);

  return (
    <span className="sp-menu">
      <button
        ref={anchorRef}
        type="button"
        className={triggerClasses.join(" ")}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        title={title ?? ariaLabel}
        data-action-menu-trigger="true"
        onClick={() => {
          if (disabled) return;
          if (open) {
            close(false);
          } else {
            focusTargetRef.current = null;
            setOpen(true);
          }
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {isIconTrigger ? MORE_ICON : trigger}
      </button>
      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            id={menuId}
            role="menu"
            aria-label={ariaLabel}
            className="paper-popover sp-menu-list"
          >
            {visibleItems.map((item, index) => (
              <div key={item.id} className="sp-menu-entry">
                {item.separatorBefore && index > 0 && (
                  <hr className="sp-menu-separator" role="separator" />
                )}
                <button
                  ref={(el) => {
                    itemRefs.current[index] = el;
                  }}
                  type="button"
                  role={item.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
                  aria-checked={item.checked}
                  disabled={item.disabled}
                  data-action-menu-item={item.id}
                  className={`sp-menu-item${item.danger ? " sp-menu-item--danger" : ""}`}
                  onClick={() => {
                    if (item.disabled) return;
                    close(false);
                    item.onSelect();
                  }}
                  onKeyDown={(event) => onMenuItemKeyDown(event, index)}
                >
                  {hasAnyChecked && (
                    <span className="sp-menu-item-check" aria-hidden="true">
                      {item.checked ? CHECK_ICON : null}
                    </span>
                  )}
                  {item.icon && <span className="sp-menu-item-icon" aria-hidden="true">{item.icon}</span>}
                  <span className="sp-menu-item-body">
                    <span className="sp-menu-item-label">{item.label}</span>
                    {item.description && (
                      <span className="sp-menu-item-desc">{item.description}</span>
                    )}
                  </span>
                </button>
              </div>
            ))}
          </div>
        </PopoverPortal>
      )}
    </span>
  );
}
