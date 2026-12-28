import { useCallback, useEffect, useRef, type RefObject } from "react";
import type {
  EmbeddedViewBounds,
  ShellCapturedViewImage,
  TabTransitionMode,
  UiBridge,
} from "@hikoo-core/ai-law-contracts";
import {
  TAB_BURN_DURATION_MS,
  TAB_PARTITION_DURATION_MS,
  createDissolveController,
  registerDissolveCanceler,
  type DissolveController,
  type DissolveFrame,
  type DissolveInsets,
} from "../dissolve.js";
import { isBrowser } from "../html.js";
import { motion } from "../theme.js";

export type TabDissolveMode = TabTransitionMode;

export interface DissolveSheetRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface DissolveTargetGeometry {
  frame: DissolveFrame;
  insets: DissolveInsets;
  /** Clamped CSS-pixel bounds of the book sheet before outward integer/DIP snapping. */
  sheet?: DissolveSheetRect;
  /** Passed to `capturePage(rect)` for book-shell builtin pages; omitted for full-view plugins/standalone windows. */
  captureRect?: EmbeddedViewBounds;
}

export function snapBookSheetGeometry(raw: {
  left: number;
  top: number;
  right: number;
  bottom: number;
}, viewport: { width: number; height: number }): DissolveTargetGeometry | null {
  const left = Math.max(0, Math.min(viewport.width, raw.left));
  const top = Math.max(0, Math.min(viewport.height, raw.top));
  const right = Math.max(left, Math.min(viewport.width, raw.right));
  const bottom = Math.max(top, Math.min(viewport.height, raw.bottom));
  if (right - left <= 0 || bottom - top <= 0) return null;
  const x = Math.floor(left);
  const y = Math.floor(top);
  const maxRight = Math.min(viewport.width, Math.ceil(right));
  const maxBottom = Math.min(viewport.height, Math.ceil(bottom));
  const width = maxRight - x;
  const height = maxBottom - y;
  if (width <= 0 || height <= 0) return null;
  const insets: DissolveInsets = [
    Math.max(0, top - y),
    Math.max(0, x + width - right),
    Math.max(0, y + height - bottom),
    Math.max(0, left - x),
  ];
  const frame: DissolveFrame = { x, y, width, height };
  return { frame, insets, sheet: { left, top, right, bottom }, captureRect: frame };
}

/**
 * Aligns the displayed dissolve Canvas frame to the exact CSS-pixel rectangle corresponding
 * to the native DIP crop returned by `capturePage()`, recomputing inward clip insets against
 * the clamped book sheet so fractional page zoom (`80%`/`125%`/`150%`) stays 1:1 pixel-locked.
 */
export function alignCapturedFrame(
  target: DissolveTargetGeometry,
  capturedBounds?: EmbeddedViewBounds,
): { frame: DissolveFrame; insets: DissolveInsets } {
  if (
    !capturedBounds ||
    ![capturedBounds.x, capturedBounds.y, capturedBounds.width, capturedBounds.height].every(Number.isFinite) ||
    capturedBounds.width <= 0 ||
    capturedBounds.height <= 0
  ) {
    return { frame: target.frame, insets: target.insets };
  }
  const frame: DissolveFrame = {
    x: capturedBounds.x,
    y: capturedBounds.y,
    width: capturedBounds.width,
    height: capturedBounds.height,
  };
  if (!target.sheet) {
    return { frame, insets: target.insets };
  }
  const insets: DissolveInsets = [
    Math.max(0, target.sheet.top - frame.y),
    Math.max(0, frame.x + frame.width - target.sheet.right),
    Math.max(0, frame.y + frame.height - target.sheet.bottom),
    Math.max(0, target.sheet.left - frame.x),
  ];
  return { frame, insets };
}

/**
 * Resolves the exact dissolve overlay bounds below the `.paper-tablist` strip so the sliding
 * `.paper-tab-ink` indicator remains 100% visible during both partition & focusEdge dissolves (M4-4):
 * - Main book shell builtin pages (`#work-area` containing the tab group): book sheet below tablist.
 * - Embedded plugin `WebContentsView` & standalone `--open` windows: viewport area below tablist.
 */
export function resolveDissolveTarget(container: HTMLElement | null): DissolveTargetGeometry | null {
  if (!isBrowser()) return null;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw <= 0 || vh <= 0) return null;
  const tablist =
    container?.querySelector<HTMLElement>(":scope > .paper-tabbar") ??
    container?.querySelector<HTMLElement>(":scope > .paper-tablist") ??
    container?.querySelector<HTMLElement>(".paper-tablist");
  const tablistBottom = tablist ? tablist.getBoundingClientRect().bottom : 0;
  const workArea = document.getElementById("work-area");
  if (workArea && container && workArea.contains(container)) {
    const rect = workArea.getBoundingClientRect();
    const top =
      tablistBottom > rect.top && tablistBottom < rect.bottom ? tablistBottom : rect.top;
    return snapBookSheetGeometry(
      { left: rect.left, top, right: rect.right, bottom: rect.bottom },
      { width: vw, height: vh },
    );
  }
  if (tablistBottom > 0 && tablistBottom < vh) {
    return snapBookSheetGeometry(
      { left: 0, top: tablistBottom, right: vw, bottom: vh },
      { width: vw, height: vh },
    );
  }
  return {
    frame: { x: 0, y: 0, width: vw, height: vh },
    insets: [0, 0, 0, 0],
  };
}

const CAPTURE_WAIT_MS = 200;

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/**
 * Orchestrates zero-flicker real-screenshot Canvas dissolve transitions for `<PaperTabs>`:
 * capture old view → decode & cover old pixels → commit new Tab underneath → dissolve old pixels away.
 */
export function useTabDissolve(
  bridge: UiBridge | null,
  mode: TabDissolveMode,
  containerRef: RefObject<HTMLElement | null>,
) {
  const controllerRef = useRef<DissolveController | null>(null);
  const genRef = useRef(0);
  const pendingCommitRef = useRef<(() => void) | null>(null);
  const unregisterInFlightRef = useRef<(() => void) | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const bridgeRef = useRef<UiBridge | null>(bridge);
  bridgeRef.current = bridge;

  const flushAndCancel = useCallback((commitPending: boolean) => {
    genRef.current += 1;
    unregisterInFlightRef.current?.();
    unregisterInFlightRef.current = null;
    const commit = pendingCommitRef.current;
    pendingCommitRef.current = null;
    controllerRef.current?.cancel();
    if (commitPending && commit) commit();
  }, []);

  useEffect(() => {
    if (!isBrowser()) return;
    const onResize = () => flushAndCancel(true);
    const onVisibility = () => {
      if (document.hidden) flushAndCancel(true);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("pagehide", onResize);
    document.addEventListener("visibilitychange", onVisibility);
    const unsubMotion = motion.subscribe((state) => {
      if (state.reduced) flushAndCancel(true);
    });
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pagehide", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
      unsubMotion();
      genRef.current += 1;
      unregisterInFlightRef.current?.();
      unregisterInFlightRef.current = null;
      pendingCommitRef.current = null;
      controllerRef.current?.destroy();
      controllerRef.current = null;
    };
  }, [flushAndCancel]);

  useEffect(() => {
    if (mode === "none") flushAndCancel(true);
  }, [mode, flushAndCancel]);

  const cancel = useCallback(() => {
    flushAndCancel(false);
  }, [flushAndCancel]);

  const trigger = useCallback(
    (
      clientX: number,
      clientY: number,
      commit: () => void,
      isCommitted?: () => boolean,
    ) => {
      const activeMode = modeRef.current;
      const captureFn = bridgeRef.current?.capturePage;
      if (
        activeMode === "none" ||
        !isBrowser() ||
        typeof captureFn !== "function" ||
        motion.reduced()
      ) {
        flushAndCancel(false);
        commit();
        return;
      }

      unregisterInFlightRef.current?.();
      unregisterInFlightRef.current = null;
      const gen = ++genRef.current;
      pendingCommitRef.current = commit;
      const controller = controllerRef.current ?? (controllerRef.current = createDissolveController());
      const wasPlaying = controller.isActive();
      if (wasPlaying) controller.cancel();

      const unregister = registerDissolveCanceler(() => {
        if (genRef.current === gen) flushAndCancel(false);
      });
      unregisterInFlightRef.current = unregister;

      void (async () => {
        try {
          // When interrupting an active dissolve, wait one frame so the cancelled canvas clears
          // before capturing the live pixels underneath.
          if (wasPlaying) {
            await nextFrame();
            if (gen !== genRef.current) return;
          }

          const target = resolveDissolveTarget(containerRef.current);
          if (!target) {
            if (gen !== genRef.current) return;
            pendingCommitRef.current = null;
            commit();
            return;
          }

          const startW = window.innerWidth;
          const startH = window.innerHeight;
          let captured: ShellCapturedViewImage | null = null;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            // The tab switch waits on this capture, so never let a slow one hold the click.
            captured = await Promise.race([
              captureFn(target.captureRect),
              new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CAPTURE_WAIT_MS); }),
            ]);
          } catch {
            captured = null;
          } finally {
            clearTimeout(timer);
          }
          if (gen !== genRef.current) return;

          const render = alignCapturedFrame(target, captured?.bounds);
          const frameAspect = render.frame.width / render.frame.height;
          const capturedAspect =
            captured && captured.width > 0 && captured.height > 0
              ? captured.width / captured.height
              : 0;
          const sizeMatches =
            Boolean(captured?.dataUrl) &&
            startW === window.innerWidth &&
            startH === window.innerHeight &&
            capturedAspect > 0 &&
            Math.abs(capturedAspect - frameAspect) < 0.03;

          if (!sizeMatches || !captured) {
            pendingCommitRef.current = null;
            commit();
            return;
          }

          const prepared = await controller.prepare(captured.dataUrl, render.frame, render.insets);
          if (gen !== genRef.current) {
            if (prepared) controller.cancel();
            return;
          }

          pendingCommitRef.current = null;
          commit();
          if (!prepared) return;

          // Wait two frames so React commits and paints the new Tab underneath the opaque snapshot
          // before the first dissolve frame punches through.
          await nextFrame();
          if (gen !== genRef.current) return;
          await nextFrame();
          if (gen !== genRef.current) return;

          // If the host page deferred switching (e.g. unsaved-changes confirmation), drop the
          // prepared snapshot instead of dissolving the unchanged page.
          if (isCommitted && !isCommitted()) {
            controller.cancel();
            return;
          }

          await controller.play(
            activeMode,
            clientX - render.frame.x,
            clientY - render.frame.y,
            () =>
              Boolean(containerRef.current?.isConnected && containerRef.current.offsetParent !== null) &&
              (!isCommitted || isCommitted()),
            activeMode === "focusEdge" ? TAB_BURN_DURATION_MS : TAB_PARTITION_DURATION_MS,
          );
        } finally {
          unregister();
          if (unregisterInFlightRef.current === unregister) {
            unregisterInFlightRef.current = null;
          }
        }
      })();
    },
    [containerRef, flushAndCancel],
  );

  return { trigger, cancel };
}
