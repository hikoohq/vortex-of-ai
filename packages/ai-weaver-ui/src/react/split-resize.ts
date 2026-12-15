import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import {
  clampSplitShare,
  resolveSplitSnap,
  splitShareRange,
  type SplitBounds,
} from "./workbench-model.js";

export interface SplitResizeOptions {
  rootRef: RefObject<HTMLElement | null>;
  railRef: RefObject<HTMLElement | null>;
  share: number;
  defaultShare: number;
  onCommit: (share: number) => void;
  onReset?: () => void;
  minList: number;
  minDetail: number;
  enabled: boolean;
  /** Snap to a full view when released this close (px) to an edge; 0 = off. */
  snapDistance: number;
  onSnap: (mode: "detail" | "list") => void;
}

const STEP = 2;

/**
 * Pointer and keyboard resizing for the list/detail rail. While dragging, the
 * grid columns are written straight to CSS variables (no React re-render per
 * frame); the final share is committed once on release.
 */
export function useSplitResize({
  rootRef,
  railRef,
  share,
  defaultShare,
  onCommit,
  onReset,
  minList,
  minDetail,
  enabled,
  snapDistance,
  onSnap,
}: SplitResizeOptions) {
  const [dragging, setDragging] = useState(false);
  const live = useRef(share);
  live.current = dragging ? live.current : share;

  const bounds = useCallback((): SplitBounds => {
    const root = rootRef.current;
    const rail = railRef.current?.offsetWidth ?? 0;
    return { available: (root?.clientWidth ?? 0) - rail, minList, minDetail };
  }, [rootRef, railRef, minList, minDetail]);

  const paint = (next: number) => {
    const root = rootRef.current;
    if (!root) return;
    root.style.setProperty("--sld-list-share", `${next}fr`);
    root.style.setProperty("--sld-detail-share", `${100 - next}fr`);
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    const root = rootRef.current;
    if (!enabled || !root || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const rect = root.getBoundingClientRect();
    const railHalf = (railRef.current?.offsetWidth ?? 0) / 2;
    const limits = bounds();
    const before = share;
    let snap: "detail" | "list" | null = null;
    let moved = false;
    const move = (clientX: number) => {
      const listPx = clientX - rect.left - railHalf;
      const next = clampSplitShare((listPx / limits.available) * 100, limits);
      if (next !== before) moved = true;
      live.current = next;
      paint(next);
      snap = resolveSplitSnap(listPx, limits.available, snapDistance);
      if (snap) root.dataset.sldSnap = snap;
      else delete root.dataset.sldSnap;
    };
    const target = event.currentTarget;
    const onMove = (e: globalThis.PointerEvent) => move(e.clientX);
    const onUp = (e: globalThis.PointerEvent) => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
      if (target.hasPointerCapture(e.pointerId)) target.releasePointerCapture(e.pointerId);
      delete root.dataset.sldDragging;
      delete root.dataset.sldSnap;
      setDragging(false);
      if (snap) {
        // Keep the old width for when the user comes back to the split view.
        live.current = before;
        paint(before);
        onSnap(snap);
      } else if (moved && live.current !== before) {
        onCommit(live.current);
      }
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
    root.dataset.sldDragging = "true";
    setDragging(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!enabled) return;
    const limits = bounds();
    const [min, max] = splitShareRange(limits);
    if (event.key === "Enter") {
      event.preventDefault();
      if (onReset) onReset();
      else onCommit(clampSplitShare(defaultShare, limits));
      return;
    }
    let next: number | undefined;
    if (event.key === "ArrowLeft") next = share - STEP;
    else if (event.key === "ArrowRight") next = share + STEP;
    else if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    if (next === undefined) return;
    event.preventDefault();
    onCommit(clampSplitShare(next, limits));
  };

  const range = enabled ? splitShareRange(bounds()) : [10, 90];

  return {
    dragging,
    range,
    separatorProps: {
      onPointerDown,
      onKeyDown,
      onDoubleClick: () => {
        if (!enabled) return;
        if (onReset) onReset();
        else onCommit(clampSplitShare(defaultShare, bounds()));
      },
    },
  };
}
