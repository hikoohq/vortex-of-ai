import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { tr } from "../i18n.js";
import { useUiLocale } from "./bridge.js";
import { PopoverPortal, useAnchoredPopover } from "./popover.js";
import { useSurfaceScopeActive } from "./surface-scope.js";

export interface HelpTipProps {
  /** 说明正文；传入 null / undefined / "" / false 时直接返回 null，零 DOM 渲染 */
  content: ReactNode;
  /** 可选简短小标题（≤ 16 字），一般无需设置 */
  title?: ReactNode;
  /** 关联字段名，用于自动拼装无障碍名称 */
  fieldLabel?: string;
  /** 显式覆盖按钮 aria-label；未传时使用 fieldLabel 或默认 shared.helpTip.aria */
  ariaLabel?: string;
  /** 首选弹出方向，默认 "top"，空间不足时由 useAnchoredPopover 自动翻转 */
  placement?: "top" | "bottom";
  /** 水平对齐，默认 "start" */
  align?: "start" | "end";
  /** 浮层最大宽度（px），默认 300，硬上限夹紧至 [200, 360] */
  maxWidth?: number;
  /** 触发按钮附加类名 */
  className?: string;
}

const HOVER_OPEN_DELAY_MS = 140;
const HOVER_CLOSE_DELAY_MS = 120;

function hasRenderableContent(content: ReactNode): boolean {
  if (content === null || content === undefined || typeof content === "boolean") return false;
  if (typeof content === "string") return content.trim().length > 0;
  return true;
}

function clampMaxWidth(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 300;
  return Math.min(360, Math.max(200, Math.round(value)));
}

function isMouseLikePointer(pointerType: string | undefined): boolean {
  return pointerType !== "touch" && pointerType !== "pen";
}

function HelpTipInner({
  content,
  title,
  fieldLabel,
  ariaLabel,
  placement = "top",
  align = "start",
  maxWidth,
  className = "",
}: HelpTipProps) {
  useUiLocale();
  const popoverId = useId();
  const scopeActive = useSurfaceScopeActive();
  const [pinned, setPinned] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
  }, [clearOpenTimer, clearCloseTimer]);

  const scheduleHoverClose = useCallback(() => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHoverOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [clearCloseTimer]);

  useEffect(() => clearTimers, [clearTimers]);

  useEffect(() => {
    if (!scopeActive) {
      clearTimers();
      setHoverOpen(false);
      setPinned(false);
    }
  }, [scopeActive, clearTimers]);

  const open = scopeActive && (pinned || hoverOpen);
  const clampedMaxWidth = clampMaxWidth(maxWidth);
  const closeRef = useRef<(restoreFocus: boolean) => void>(() => {});
  const { anchorRef, popoverRef } = useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(
    open,
    (restoreFocus) => closeRef.current(restoreFocus),
    {
      placement,
      align,
      offset: 6,
      matchWidth: false,
      maxWidth: clampedMaxWidth,
    },
  );

  closeRef.current = (restoreFocus: boolean) => {
    clearTimers();
    const wasPinned = pinnedRef.current;
    setHoverOpen(false);
    setPinned(false);
    if (restoreFocus && typeof document !== "undefined") {
      const anchor = anchorRef.current;
      const pop = popoverRef.current;
      const active = document.activeElement;
      const focusInside =
        active !== null &&
        (active === anchor ||
          Boolean(anchor?.contains(active as Node)) ||
          Boolean(pop?.contains(active as Node)));
      if (focusInside || (wasPinned && (!active || active === document.body))) {
        try {
          anchor?.focus({ preventScroll: true });
        } catch {
          anchor?.focus?.();
        }
      }
    }
  };

  const resolvedAriaLabel =
    ariaLabel ??
    (fieldLabel?.trim()
      ? tr("shared.helpTip.ariaNamed", "{field}说明", { field: fieldLabel.trim() })
      : tr("shared.helpTip.aria", "查看说明"));

  const btnClasses = ["sp-help-tip-btn", className].filter(Boolean).join(" ");

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className={btnClasses}
        aria-label={resolvedAriaLabel}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-describedby={open ? popoverId : undefined}
        data-open={open ? "true" : undefined}
        data-pinned={pinned ? "true" : undefined}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          clearTimers();
          setHoverOpen(false);
          setPinned((prev) => !prev);
        }}
        onPointerEnter={(event) => {
          if (!isMouseLikePointer(event.pointerType) || !scopeActive) return;
          clearCloseTimer();
          if (pinnedRef.current || hoverOpen) return;
          clearOpenTimer();
          openTimerRef.current = window.setTimeout(() => {
            openTimerRef.current = null;
            setHoverOpen(true);
          }, HOVER_OPEN_DELAY_MS);
        }}
        onPointerLeave={(event) => {
          if (!isMouseLikePointer(event.pointerType)) return;
          clearOpenTimer();
          if (pinnedRef.current) return;
          scheduleHoverClose();
        }}
      >
        <span aria-hidden="true">?</span>
      </button>
      {open && (
        <PopoverPortal>
          <div
            ref={popoverRef}
            id={popoverId}
            role={pinned ? "region" : "tooltip"}
            aria-label={resolvedAriaLabel}
            className="paper-popover sp-help-tip-popover"
            data-pinned={pinned ? "true" : undefined}
            onPointerEnter={(event) => {
              if (!isMouseLikePointer(event.pointerType)) return;
              clearCloseTimer();
            }}
            onPointerLeave={(event) => {
              if (!isMouseLikePointer(event.pointerType)) return;
              if (pinnedRef.current) return;
              scheduleHoverClose();
            }}
            onClick={(event) => {
              event.stopPropagation();
            }}
          >
            {title !== undefined && title !== null && title !== false && (
              <div className="sp-help-tip-title">{title}</div>
            )}
            <div className="sp-help-tip-content">{content}</div>
          </div>
        </PopoverPortal>
      )}
    </>
  );
}

/**
 * Quiet `?` hover/click disclosure primitive for low-frequency technical explanations.
 * Zero layout footprint while closed; portals via `<PopoverPortal>` and integrates with
 * `dialogStack` Escape interception.
 */
export function HelpTip(props: HelpTipProps) {
  if (!hasRenderableContent(props.content)) return null;
  return <HelpTipInner {...props} />;
}
