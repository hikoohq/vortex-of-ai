import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { isBrowser } from "../html.js";
import { dialogStack, ESCAPE_PRIORITY_POPOVER } from "./dialog-stack.js";
import { useSurfaceScopeActive } from "./surface-scope.js";

export interface AnchoredPopoverOptions {
  align?: "start" | "end";
  /** Preferred side relative to the anchor ("bottom" default, or "top" for upward menus above composers). */
  placement?: "bottom" | "top";
  /** Gap between anchor and popover in px. */
  offset?: number;
  /** Match the anchor width as a minimum. Default true. */
  matchWidth?: boolean;
  /** Optional minimum popover width in px (clamped to available viewport width). */
  minWidth?: number;
  /** Optional maximum popover width in px (clamped to available viewport width). */
  maxWidth?: number;
  /** Optional enclosing element whose descendants count as inside the anchor for outside-click dismissal. */
  boundaryRef?: RefObject<HTMLElement | null>;
}

/**
 * Renders an anchored popover into `document.body` so it escapes drawers, modals,
 * transformed layers, and scrolling containers with zero clipping.
 */
export function PopoverPortal({ children }: { children: ReactNode }) {
  const scopeActive = useSurfaceScopeActive();
  if (!scopeActive) return null;
  if (!isBrowser() || typeof document === "undefined" || !document.body) {
    return <>{children}</>;
  }
  return createPortal(children, document.body);
}

const SCROLL_OVERFLOW_RE = /^(?:auto|scroll|overlay)$/;

interface ScrollAncestorBounds {
  top: number;
  bottom: number;
  left: number;
  right: number;
  hasVerticalScrollContainer: boolean;
}

function getScrollAncestorBounds(anchor: HTMLElement, viewW: number, viewH: number): ScrollAncestorBounds {
  let top = 0;
  let bottom = viewH;
  let left = 0;
  let right = viewW;
  let hasVerticalScrollContainer = false;
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return { top, bottom, left, right, hasVerticalScrollContainer };
  }
  let cur = anchor.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    const overflowY = style?.overflowY ?? "";
    const overflowX = style?.overflowX ?? "";
    const isScrollY = SCROLL_OVERFLOW_RE.test(overflowY);
    const isScrollX = SCROLL_OVERFLOW_RE.test(overflowX);
    if (isScrollY || isScrollX) {
      const r = cur.getBoundingClientRect();
      if (r.height > 0 && r.bottom > r.top) {
        const verticalScrollable = isScrollY && cur.scrollHeight > cur.clientHeight + 1;
        if (verticalScrollable) {
          top = Math.max(top, r.top);
          bottom = Math.min(bottom, r.bottom);
          hasVerticalScrollContainer = true;
        }
      }
      if (r.width > 0 && r.right > r.left) {
        const horizontalScrollable = isScrollX && cur.scrollWidth > cur.clientWidth + 1;
        if (horizontalScrollable) {
          left = Math.max(left, r.left);
          right = Math.min(right, r.right);
        }
      }
    }
    cur = cur.parentElement;
  }
  return { top, bottom, left, right, hasVerticalScrollContainer };
}

function getTopChromeBottom(anchor: HTMLElement, viewH: number): number {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return 0;
  if (anchor.closest?.("[data-dialog-stack-layer='true']")) return 0;
  const chrome = document.querySelector<HTMLElement>(".sky-utility-bar");
  if (!chrome || chrome.hidden || chrome.contains(anchor)) return 0;
  const rect = chrome.getBoundingClientRect();
  if (rect.height <= 0 || rect.bottom <= 0 || rect.bottom >= viewH * 0.35) return 0;
  return rect.bottom + 4;
}

export function isAnchorSubstantiallyClipped(
  rect: { top: number; bottom: number; left: number; right: number; width: number; height: number },
  clip: { top: number; bottom: number; left: number; right: number },
): boolean {
  if (rect.width === 0 && rect.height === 0) return false;
  if (rect.bottom <= clip.top + 1 || rect.top >= clip.bottom - 1) return true;
  if (rect.right <= clip.left + 1 || rect.left >= clip.right - 1) return true;
  const visibleH = Math.max(0, Math.min(rect.bottom, clip.bottom) - Math.max(rect.top, clip.top));
  if (rect.height > 0 && visibleH <= rect.height * 0.5) return true;
  const visibleW = Math.max(0, Math.min(rect.right, clip.right) - Math.max(rect.left, clip.left));
  if (rect.width > 0 && visibleW <= rect.width * 0.5) return true;
  return false;
}

export function resolveAnchoredVerticalBounds(input: {
  anchorTop: number;
  anchorBottom: number;
  viewH: number;
  pad: number;
  offset: number;
  topChromeBottom: number;
  placement: "bottom" | "top";
  scrollBounds: Pick<ScrollAncestorBounds, "top" | "bottom" | "hasVerticalScrollContainer">;
}): { minTop: number; maxBottom: number; spaceAbove: number; spaceBelow: number } {
  const { anchorTop, anchorBottom, viewH, pad, offset, topChromeBottom, placement, scrollBounds } = input;
  const baseMinTop = Math.max(pad, topChromeBottom);
  const containerTop =
    scrollBounds.hasVerticalScrollContainer && scrollBounds.top > baseMinTop
      ? Math.min(scrollBounds.top, Math.max(baseMinTop, viewH - pad - 120))
      : baseMinTop;
  const containerBottom =
    scrollBounds.hasVerticalScrollContainer && scrollBounds.bottom - containerTop >= 180
      ? Math.min(viewH - pad, scrollBounds.bottom)
      : viewH - pad;
  const containerSpaceAbove = anchorTop - offset - containerTop;
  const containerSpaceBelow = containerBottom - anchorBottom - offset;
  const rawSpaceAbove = anchorTop - offset - baseMinTop;
  const rawSpaceBelow = viewH - anchorBottom - offset - pad;

  const useContainerTop =
    placement === "top"
      ? containerSpaceAbove >= 120 || containerSpaceAbove >= rawSpaceAbove
      : Math.max(containerSpaceAbove, containerSpaceBelow) >= 120;
  const minTop = useContainerTop ? containerTop : baseMinTop;
  const spaceAbove = useContainerTop ? containerSpaceAbove : rawSpaceAbove;

  const useContainerBottom =
    placement === "bottom"
      ? containerSpaceBelow >= 120 || containerSpaceBelow >= rawSpaceBelow
      : Math.max(containerSpaceBelow, spaceAbove) >= 120;
  const maxBottom = useContainerBottom ? containerBottom : viewH - pad;
  const spaceBelow = useContainerBottom ? containerSpaceBelow : rawSpaceBelow;

  return { minTop, maxBottom, spaceAbove, spaceBelow };
}

function isAnchorOutOfScrollBounds(
  anchor: HTMLElement,
  viewW: number,
  viewH: number,
  scrollTarget?: EventTarget | null,
): boolean {
  const rect = anchor.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const bounds = getScrollAncestorBounds(anchor, viewW, viewH);
  let clipTop = bounds.top;
  let clipBottom = bounds.bottom;
  let clipLeft = bounds.left;
  let clipRight = bounds.right;
  if (
    scrollTarget instanceof HTMLElement &&
    scrollTarget !== document.body &&
    scrollTarget !== document.documentElement &&
    scrollTarget.contains(anchor)
  ) {
    const tr = scrollTarget.getBoundingClientRect();
    if (tr.height > 0 && tr.bottom > tr.top) {
      clipTop = Math.max(clipTop, tr.top);
      clipBottom = Math.min(clipBottom, tr.bottom);
    }
    if (tr.width > 0 && tr.right > tr.left) {
      clipLeft = Math.max(clipLeft, tr.left);
      clipRight = Math.min(clipRight, tr.right);
    }
  }
  const chromeTop = getTopChromeBottom(anchor, viewH);
  if (chromeTop > clipTop) clipTop = chromeTop;
  return isAnchorSubstantiallyClipped(rect, {
    top: clipTop,
    bottom: clipBottom,
    left: clipLeft,
    right: clipRight,
  });
}

/**
 * Positions a `position: fixed` popover under its anchor so it escapes
 * scrolling list panes and drawers, flips above when there is more room above,
 * clamps max-height to available viewport space, and stays within safe bounds.
 *
 * `onClose(restoreFocus)` fires on Escape (true), outside pointer (false), or
 * when the anchor scrolls outside its scrollable ancestor / viewport bounds.
 */
export function useAnchoredPopover<A extends HTMLElement, P extends HTMLElement>(
  open: boolean,
  onClose: (restoreFocus: boolean) => void,
  { align = "start", placement = "bottom", offset = 6, matchWidth = true, minWidth, maxWidth, boundaryRef }: AnchoredPopoverOptions = {},
) {
  const scopeActive = useSurfaceScopeActive();
  const effectiveOpen = open && scopeActive;
  const anchorRef = useRef<A | null>(null);
  const popoverRef = useRef<P | null>(null);
  const boundaryRefHolder = useRef(boundaryRef);
  boundaryRefHolder.current = boundaryRef;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const prevScopeActiveRef = useRef(scopeActive);

  useEffect(() => {
    const wasActive = prevScopeActiveRef.current;
    prevScopeActiveRef.current = scopeActive;
    if (wasActive && !scopeActive && open) {
      onCloseRef.current(false);
    }
  }, [scopeActive, open]);

  const place = useCallback(() => {
    const anchor = anchorRef.current;
    const pop = popoverRef.current;
    if (!anchor || !pop) return;
    const rect = anchor.getBoundingClientRect();
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const viewW = Math.min(
      document.documentElement.clientWidth || window.innerWidth,
      vv?.width && vv.width > 0 ? Math.floor(vv.width) : Infinity,
    );
    const viewH = Math.min(
      window.innerHeight,
      vv?.height && vv.height > 0 ? Math.floor(vv.height) : Infinity,
    );
    const pad = viewH <= 260 ? 4 : 8;
    const viewMaxW = Math.max(160, viewW - pad * 2);

    let effectiveCapW = viewMaxW;
    if (maxWidth !== undefined) {
      effectiveCapW = Math.max(160, Math.min(maxWidth, viewMaxW));
      pop.style.maxWidth = `${effectiveCapW}px`;
    } else {
      pop.style.maxWidth = "";
      const computed = typeof window !== "undefined" ? window.getComputedStyle?.(pop) : null;
      const cssMaxW = computed
        ? Number.parseFloat(computed.maxWidth || computed.getPropertyValue?.("max-width") || "")
        : Number.NaN;
      if (Number.isFinite(cssMaxW) && cssMaxW > 0) {
        effectiveCapW = Math.min(cssMaxW, viewMaxW);
        if (cssMaxW > viewMaxW) pop.style.maxWidth = `${viewMaxW}px`;
      } else {
        pop.style.maxWidth = `${viewMaxW}px`;
      }
    }

    const floorW = Math.min(
      Math.max(matchWidth ? Math.round(rect.width) : 0, minWidth ?? 0),
      effectiveCapW,
    );
    pop.style.minWidth = floorW > 0 ? `${floorW}px` : "";
    pop.style.maxHeight = "";

    const inBody = pop.parentElement === document.body;
    let originLeft = 0;
    let originTop = 0;
    let naturalH = pop.offsetHeight;
    if (!inBody) {
      pop.style.left = "0px";
      pop.style.top = "0px";
      const origin = pop.getBoundingClientRect();
      originLeft = origin.left;
      originTop = origin.top;
      naturalH = origin.height;
    }

    const scrollBounds = getScrollAncestorBounds(anchor, viewW, viewH);
    const topChromeBottom = getTopChromeBottom(anchor, viewH);
    const { minTop, maxBottom, spaceAbove, spaceBelow } = resolveAnchoredVerticalBounds({
      anchorTop: rect.top,
      anchorBottom: rect.bottom,
      viewH,
      pad,
      offset,
      topChromeBottom,
      placement,
      scrollBounds,
    });

    const openAbove =
      placement === "top"
        ? spaceAbove >= Math.min(naturalH || 120, 140) || spaceAbove >= spaceBelow
        : naturalH > spaceBelow && spaceAbove > spaceBelow;
    const availableHeight = openAbove ? spaceAbove : spaceBelow;
    const hardCeiling = Math.max(32, Math.floor(maxBottom - minTop));
    const maxBudget = Math.max(32, Math.floor(Math.min(availableHeight > 48 ? availableHeight : hardCeiling, hardCeiling)));
    const cappedMaxH = Math.min(maxBudget, Math.max(Math.min(120, maxBudget), Math.floor(viewH * 0.72)));
    pop.style.maxHeight = `${cappedMaxH}px`;

    const width = inBody ? pop.offsetWidth : pop.getBoundingClientRect().width;
    const height = inBody ? pop.offsetHeight : pop.getBoundingClientRect().height;
    const clampedH = Math.min(height, cappedMaxH);
    let left = align === "end" ? rect.right - width : rect.left;
    left = Math.min(Math.max(pad, left), Math.max(pad, viewW - width - pad));
    pop.style.left = `${Math.round(left - originLeft)}px`;

    if (placement === "top" && openAbove && inBody) {
      const layoutViewH = window.innerHeight;
      const desiredBottom = layoutViewH - rect.top + offset;
      const maxAllowedBottom = Math.max(pad, layoutViewH - minTop - clampedH);
      const minAllowedBottom = Math.max(pad, layoutViewH - maxBottom);
      const bottom = Math.min(Math.max(minAllowedBottom, desiredBottom), maxAllowedBottom);
      pop.style.top = "";
      pop.style.bottom = `${Math.round(bottom)}px`;
    } else {
      pop.style.bottom = "";
      let top = openAbove ? rect.top - clampedH - offset : rect.bottom + offset;
      top = Math.min(Math.max(minTop, top), Math.max(minTop, maxBottom - clampedH));
      pop.style.top = `${Math.round(top - originTop)}px`;
    }
    pop.style.transformOrigin = `${align === "end" ? "right" : "left"} ${openAbove ? "bottom" : "top"}`;
    pop.dataset.placement = openAbove ? "top" : "bottom";
    pop.dataset.placed = "true";
  }, [align, placement, offset, matchWidth, minWidth, maxWidth]);

  useLayoutEffect(() => {
    if (effectiveOpen) place();
  }, [effectiveOpen, place]);

  useEffect(() => {
    if (!effectiveOpen) return;
    let ro: ResizeObserver | null = null;
    let popRaf = 0;
    let lastPopW: number | null = null;
    let lastPopH: number | null = null;
    const pop = popoverRef.current;
    if (typeof ResizeObserver !== "undefined" && pop) {
      ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target !== pop) continue;
          const w = Math.round(entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width);
          const h = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
          if (lastPopW === null || lastPopH === null) {
            lastPopW = w;
            lastPopH = h;
          } else if (Math.abs(w - lastPopW) >= 1 || Math.abs(h - lastPopH) >= 1) {
            lastPopW = w;
            lastPopH = h;
            if (!popRaf) {
              popRaf = window.requestAnimationFrame(() => {
                popRaf = 0;
                place();
              });
            }
          }
        }
      });
      ro.observe(pop);
    }
    const inside = (target: EventTarget | null) =>
      target instanceof Node &&
      Boolean(
        anchorRef.current?.contains(target) ||
          boundaryRefHolder.current?.current?.contains(target) ||
          popoverRef.current?.contains(target),
      );
    const onPointer = (event: PointerEvent) => {
      if (!inside(event.target)) onCloseRef.current(false);
    };
    const unregOverlay = dialogStack.registerOverlay();
    const unregEsc = dialogStack.registerEscapeInterceptor(
      () => anchorRef.current ?? popoverRef.current,
      () => {
        onCloseRef.current(true);
        return true;
      },
      ESCAPE_PRIORITY_POPOVER,
    );
    const closeIfObscured = () => {
      const topLayer = dialogStack.topLayer();
      if (!topLayer) return;
      const ownerLayer = anchorRef.current?.closest?.("[data-dialog-stack-layer='true']") ?? null;
      if (ownerLayer !== topLayer) {
        onCloseRef.current(false);
      }
    };
    closeIfObscured();
    const unsubStack = dialogStack.subscribe(closeIfObscured);
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && popoverRef.current?.contains(target)) return;
      const anchor = anchorRef.current;
      if (!anchor) return;
      const isAncestorScroll =
        target === document ||
        target === document.documentElement ||
        target === document.body ||
        (target instanceof Node && target.contains(anchor));
      if (!isAncestorScroll) return;
      if (isAnchorOutOfScrollBounds(anchor, document.documentElement.clientWidth, window.innerHeight, target)) {
        onCloseRef.current(false);
        return;
      }
      place();
    };
    document.addEventListener("pointerdown", onPointer, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    window.visualViewport?.addEventListener?.("resize", place);
    window.visualViewport?.addEventListener?.("scroll", place);
    return () => {
      if (popRaf) window.cancelAnimationFrame(popRaf);
      ro?.disconnect();
      unregOverlay();
      unregEsc();
      unsubStack();
      document.removeEventListener("pointerdown", onPointer, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener?.("resize", place);
      window.visualViewport?.removeEventListener?.("scroll", place);
    };
  }, [effectiveOpen, place]);

  return { anchorRef, popoverRef, place };
}

export interface PaperTooltipProps {
  /** Tooltip label. Blank disables the tooltip without remounting children. */
  label: string;
  /** Preferred side relative to the anchor; flips automatically if tighter. Default "top". */
  placement?: "top" | "bottom";
  /** Hover enter delay in ms (fine pointer only). Default 80. */
  delayMs?: number;
  className?: string;
  children: ReactNode;
}

function matchesFocusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

function findTooltipTarget(anchor: HTMLElement): HTMLElement {
  const active = document.activeElement;
  if (active instanceof HTMLElement && anchor.contains(active)) return active;
  const focusable = anchor.querySelector<HTMLElement>(
    'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
  );
  return focusable ?? anchor;
}

/**
 * Portal-based paper-and-ink tooltip escaping overflow/scroll clipping.
 * Opens on fine-pointer hover (80ms enter / 0ms leave) and keyboard `:focus-visible`,
 * works cleanly around disabled/busy controls without `cloneElement`, and dismisses
 * immediately on Escape, scroll, or pointerdown.
 */
export function PaperTooltip({
  label,
  placement = "top",
  delayMs = 80,
  className = "",
  children,
}: PaperTooltipProps) {
  const scopeActive = useSurfaceScopeActive();
  const trimmed = label.trim();
  const tooltipId = useId();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const anchorRef = useRef<HTMLSpanElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const closeNow = useCallback(() => {
    clearTimer();
    setPending(false);
    setOpen(false);
  }, [clearTimer]);

  const scheduleOpen = useCallback(() => {
    if (!trimmed || !scopeActive) return;
    clearTimer();
    if (delayMs <= 0) {
      setPending(false);
      setOpen(true);
      return;
    }
    setPending(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setPending(false);
      setOpen(true);
    }, delayMs);
  }, [trimmed, scopeActive, delayMs, clearTimer]);

  useEffect(() => {
    if (!trimmed || !scopeActive) closeNow();
  }, [trimmed, scopeActive, closeNow]);

  useEffect(() => clearTimer, [clearTimer]);

  const place = useCallback(() => {
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const rect = anchor.getBoundingClientRect();
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    const viewW = Math.min(
      document.documentElement.clientWidth || window.innerWidth,
      vv?.width && vv.width > 0 ? Math.floor(vv.width) : Infinity,
    );
    const viewH = Math.min(
      window.innerHeight,
      vv?.height && vv.height > 0 ? Math.floor(vv.height) : Infinity,
    );
    const pad = viewH <= 260 ? 4 : 8;
    const offset = 7;

    tip.style.left = "0px";
    tip.style.top = "0px";

    const origin = tip.getBoundingClientRect();
    const width = origin.width;
    const height = origin.height;
    const spaceAbove = rect.top - offset - pad;
    const spaceBelow = viewH - rect.bottom - offset - pad;
    const resolved: "top" | "bottom" =
      placement === "bottom"
        ? height > spaceBelow && spaceAbove > spaceBelow
          ? "top"
          : "bottom"
        : height > spaceAbove && spaceBelow > spaceAbove
          ? "bottom"
          : "top";

    const rawLeft = rect.left + rect.width / 2 - width / 2;
    const left = Math.min(Math.max(pad, rawLeft), Math.max(pad, viewW - width - pad));
    const rawTop = resolved === "top" ? rect.top - height - offset : rect.bottom + offset;
    const top = Math.min(Math.max(pad, rawTop), Math.max(pad, viewH - height - pad));

    tip.style.left = `${Math.round(left - origin.left)}px`;
    tip.style.top = `${Math.round(top - origin.top)}px`;
    tip.dataset.placement = resolved;
    tip.dataset.placed = "true";
  }, [placement]);

  useLayoutEffect(() => {
    if (open && trimmed) place();
  }, [open, trimmed, label, place]);

  useEffect(() => {
    const anchor = anchorRef.current;
    if (!open || !trimmed || !anchor) return;
    const target = findTooltipTarget(anchor);
    const prev = target.getAttribute("aria-describedby") ?? "";
    const tokens = prev.split(/\s+/).filter(Boolean);
    if (!tokens.includes(tooltipId)) {
      target.setAttribute("aria-describedby", [...tokens, tooltipId].join(" "));
    }
    return () => {
      const cur = target.getAttribute("aria-describedby") ?? "";
      const next = cur
        .split(/\s+/)
        .filter((token) => token && token !== tooltipId);
      if (next.length) target.setAttribute("aria-describedby", next.join(" "));
      else target.removeAttribute("aria-describedby");
    };
  }, [open, trimmed, tooltipId]);

  useLayoutEffect(() => {
    if ((!open && !pending) || !trimmed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (open) event.preventDefault();
      closeNow();
    };
    const onScroll = () => closeNow();
    const onPointerDown = () => closeNow();
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    if (open) window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      if (open) window.removeEventListener("resize", place);
    };
  }, [open, pending, trimmed, closeNow, place]);

  return (
    <span
      ref={anchorRef}
      className={className ? `sp-tooltip-anchor ${className}` : "sp-tooltip-anchor"}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return;
        scheduleOpen();
      }}
      onPointerLeave={closeNow}
      onPointerDown={closeNow}
      onFocus={(event) => {
        if (!trimmed || !scopeActive) return;
        if (event.target instanceof HTMLElement && matchesFocusVisible(event.target)) {
          clearTimer();
          setPending(false);
          setOpen(true);
        }
      }}
      onBlur={closeNow}
    >
      {children}
      {open && trimmed && scopeActive && (
        <PopoverPortal>
          <div ref={tipRef} id={tooltipId} role="tooltip" className="sp-tooltip">
            {trimmed}
          </div>
        </PopoverPortal>
      )}
    </span>
  );
}
