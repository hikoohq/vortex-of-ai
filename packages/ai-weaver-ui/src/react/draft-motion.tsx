import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { PaperDraftCard } from "./paper-card.js";
import { PopoverPortal } from "./popover.js";
import type { CardDensity } from "./workbench-model.js";

export interface FlipRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface DraftPreview {
  title: string;
  meta: string;
}

export interface PendingFlip extends DraftPreview {
  id: string;
  from: FlipRect;
}

export interface ActiveFlipGhost extends DraftPreview {
  from: FlipRect;
  to: FlipRect;
}

export interface StageDraftFlipInput extends DraftPreview {
  id: string;
  sourceRect: FlipRect | DOMRect | null | undefined;
}

export interface UseDraftFlipMotionOptions {
  listWrapRef: RefObject<HTMLElement | null>;
  createOpen: boolean;
  selectedId: string | null;
  selectedVisible: boolean;
}

export interface DraftFlipMotionController {
  flipGhost: ActiveFlipGhost | null;
  flipGhostRef: RefObject<HTMLDivElement | null>;
  stageFlip: (input: StageDraftFlipInput) => void;
  clearPendingFlip: (id?: string) => void;
  resetFlip: () => void;
}

export interface DraftFlipGhostProps {
  ghost: ActiveFlipGhost | null;
  ghostRef: RefObject<HTMLDivElement | null>;
  density?: CardDensity;
  className?: string;
}

const FLIP_MAX_START_HEIGHT = 84;
const FLIP_DURATION_MS = 300;
const FLIP_EASING = "cubic-bezier(0.23, 1, 0.32, 1)";

export function isReducedMotionActive(): boolean {
  if (typeof document === "undefined") return true;
  if (document.documentElement.dataset.spReducedMotion === "true") return true;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

const ACTIVE_OVERLAY_SELECTOR =
  '.paper-popover, .sp-popover, .sp-menu-list, [role="listbox"], [role="menu"], [role="dialog"], [role="alertdialog"]';
const INACTIVE_OVERLAY_ANCESTOR_SELECTOR =
  '[hidden], [inert], [aria-hidden="true"], [data-scope-active="false"], [data-state="closing"]';

function isOverlayNodeInactive(el: Element): boolean {
  if (typeof el.closest === "function" && el.closest(INACTIVE_OVERLAY_ANCESTOR_SELECTOR)) {
    return true;
  }
  let cur: Element | null = el;
  while (cur) {
    const htmlEl = cur as HTMLElement;
    if (htmlEl.inert === true || htmlEl.hidden === true) return true;
    cur = cur.parentElement ?? (cur.parentNode && cur.parentNode.nodeType === 1 ? (cur.parentNode as Element) : null);
  }
  return false;
}

export function shouldIgnoreFormEsc(
  event: ReactKeyboardEvent | KeyboardEvent,
  container?: HTMLElement | null,
): boolean {
  if (event.key !== "Escape") return true;
  if (event.defaultPrevented) return true;
  const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
  if (nativeEvent.isComposing || (nativeEvent as KeyboardEvent).keyCode === 229) return true;
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (target?.closest('[aria-expanded="true"], [role="combobox"][aria-expanded="true"]')) return true;
  if (typeof document !== "undefined") {
    const overlays = document.querySelectorAll(ACTIVE_OVERLAY_SELECTOR);
    for (const el of overlays) {
      if (container && el === container) continue;
      if (isOverlayNodeInactive(el)) continue;
      return true;
    }
  }
  return false;
}

export function measureCardTargetRect(wrap: HTMLElement | null, id: string): FlipRect | null {
  if (!wrap) return null;
  const cells = wrap.querySelectorAll<HTMLElement>(".paper-cardlist-cell[data-card-key]");
  let cardEl: HTMLElement | null = null;
  for (const cell of cells) {
    if (cell.dataset.cardKey === id) {
      cardEl = cell;
      break;
    }
  }
  if (!cardEl) return null;
  const panel = wrap.closest<HTMLElement>(".sld-list-panel") ?? wrap;
  if (panel.getAttribute("aria-hidden") === "true") return null;
  const panelRect = panel.getBoundingClientRect();
  const targetRect = cardEl.getBoundingClientRect();
  const visible =
    targetRect.width > 0 &&
    targetRect.height > 0 &&
    panelRect.width > 0 &&
    panelRect.height > 0 &&
    targetRect.bottom > panelRect.top &&
    targetRect.top < panelRect.bottom &&
    targetRect.right > panelRect.left &&
    targetRect.left < panelRect.right;
  if (!visible) return null;
  return {
    left: targetRect.left,
    top: targetRect.top,
    width: targetRect.width,
    height: targetRect.height,
  };
}

/**
 * Shared Beat-3 FLIP settle controller for inline-create draft cards:
 * stages the source pane geometry on save, measures the settled target card once the
 * newly created item enters the visible list, animates a fixed portal ghost via WAAPI,
 * and cleans up cleanly on cancel, reduced motion, selection drift, or unmount.
 */
export function useDraftFlipMotion({
  listWrapRef,
  createOpen,
  selectedId,
  selectedVisible,
}: UseDraftFlipMotionOptions): DraftFlipMotionController {
  const [flipGhost, setFlipGhost] = useState<ActiveFlipGhost | null>(null);
  const pendingFlipRef = useRef<PendingFlip | null>(null);
  const flipGhostRef = useRef<HTMLDivElement | null>(null);

  useEffect(
    () => () => {
      pendingFlipRef.current = null;
    },
    [],
  );

  const stageFlip = useCallback((input: StageDraftFlipInput) => {
    if (!isReducedMotionActive() && input.sourceRect && input.sourceRect.width > 0) {
      pendingFlipRef.current = {
        id: input.id,
        title: input.title,
        meta: input.meta,
        from: {
          left: input.sourceRect.left,
          top: input.sourceRect.top,
          width: input.sourceRect.width,
          height: Math.min(input.sourceRect.height, FLIP_MAX_START_HEIGHT),
        },
      };
    } else {
      pendingFlipRef.current = null;
    }
  }, []);

  const clearPendingFlip = useCallback((id?: string) => {
    if (id === undefined || pendingFlipRef.current?.id === id) {
      pendingFlipRef.current = null;
    }
  }, []);

  const resetFlip = useCallback(() => {
    pendingFlipRef.current = null;
    setFlipGhost(null);
  }, []);

  useLayoutEffect(() => {
    const pending = pendingFlipRef.current;
    if (!pending || createOpen) return;
    if (selectedId !== pending.id) {
      pendingFlipRef.current = null;
      return;
    }
    if (!selectedVisible) return;
    pendingFlipRef.current = null;
    if (isReducedMotionActive()) return;
    const to = measureCardTargetRect(listWrapRef.current, pending.id);
    if (!to) return;
    setFlipGhost({ title: pending.title, meta: pending.meta, from: pending.from, to });
  }, [createOpen, listWrapRef, selectedId, selectedVisible]);

  useLayoutEffect(() => {
    if (!flipGhost) return;
    const el = flipGhostRef.current;
    if (!el || typeof el.animate !== "function") {
      setFlipGhost(null);
      return;
    }
    const dx = flipGhost.to.left - flipGhost.from.left;
    const dy = flipGhost.to.top - flipGhost.from.top;
    const sx = Math.max(0.25, flipGhost.to.width / Math.max(1, flipGhost.from.width));
    const sy = Math.max(0.4, flipGhost.to.height / Math.max(1, flipGhost.from.height));
    const anim = el.animate(
      [
        { transform: "translate3d(0, 0, 0) scale(1, 1)", opacity: 0.96 },
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`, opacity: 0.14 },
      ],
      { duration: FLIP_DURATION_MS, easing: FLIP_EASING, fill: "forwards" },
    );
    let cancelled = false;
    void Promise.resolve(anim.finished)
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setFlipGhost(null);
      });
    return () => {
      cancelled = true;
      anim.cancel();
      setFlipGhost(null);
    };
  }, [flipGhost]);

  return {
    flipGhost,
    flipGhostRef,
    stageFlip,
    clearPendingFlip,
    resetFlip,
  };
}

export function DraftFlipGhost({ ghost, ghostRef, density, className }: DraftFlipGhostProps) {
  if (!ghost) return null;
  return (
    <PopoverPortal>
      <div
        ref={ghostRef}
        className={className ? `paper-flip-ghost ${className}` : "paper-flip-ghost"}
        style={{
          left: `${ghost.from.left}px`,
          top: `${ghost.from.top}px`,
          width: `${ghost.from.width}px`,
          height: `${ghost.from.height}px`,
        }}
      >
        <PaperDraftCard
          ghost
          variant={density}
          title={ghost.title}
          meta={ghost.meta}
          style={{ position: "static", width: "100%", height: "100%" }}
        />
      </div>
    </PopoverPortal>
  );
}
