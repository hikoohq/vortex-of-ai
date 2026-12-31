import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  EmbeddedViewBounds,
  ShellViewsBridge,
  UiBridge,
} from "@hikoo-core/ai-law-contracts";
import { tr, type BookPageFaceImage, type BookPageTurnPlan } from "@hikoo-core/ai-weaver-ui";
import {
  createEmbeddedViewsController,
  type EmbeddedViewsStatePatch,
  type PageSnapshotContext,
} from "../../src/embedded-views-controller.js";
import {
  slotForPageId,
  toolForSlot,
  viewIdForPageId,
  type ShellFocusPayload,
  type ToolEntry,
} from "./types.js";

function computeHostBounds(pageId: string): EmbeddedViewBounds | null {
  const host = document.querySelector<HTMLElement>(
    `[data-embedded-host="${CSS.escape(pageId)}"]`,
  );
  const area = host ?? document.getElementById("work-area");
  if (!area) return null;
  const rect = area.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  // Round inward so native WebContentsView bounds never bleed across sub-pixel borders into sibling docks.
  const left = Math.ceil(rect.left);
  const top = Math.ceil(rect.top);
  const right = Math.floor(rect.right);
  const bottom = Math.floor(rect.bottom);
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

export interface EmbeddedViewsManager {
  embedErrors: Record<string, string>;
  staleViewIds: Readonly<Record<string, true>>;
  loadedViewIds: Readonly<Record<string, true>>;
  setPageTurnInFlight(value: boolean): void;
  hideAll(): Promise<void>;
  dispatchFocusForPage(pageId: string, focus?: ShellFocusPayload): Promise<boolean>;
  syncActive(activePageId: string, tools: readonly ToolEntry[]): Promise<void>;
  reloadStaleView(pageId: string, tools: readonly ToolEntry[]): Promise<void>;
  captureForTurn(
    plan: BookPageTurnPlan,
    rect: { x: number; y: number; width: number; height: number },
  ): Promise<{ images: Record<string, BookPageFaceImage>; cancelAnimation?: boolean }>;
  invalidateSnapshots(pageId?: string): void;
  pruneStale(tools: readonly ToolEntry[]): Promise<void>;
  /** Drops a failed, crashed or hung view and mounts it again if its page is active. */
  retryView(pageId: string, tools: readonly ToolEntry[]): Promise<void>;
}

export function useEmbeddedViews(
  views: ShellViewsBridge | null,
  bridge: UiBridge | null,
  activePageRef: { current: string },
  pendingFocusRef: { current: ShellFocusPayload | null },
  layoutKey?: string,
  toolsRef?: { current: readonly ToolEntry[] },
  snapshotContextRef?: { current: PageSnapshotContext },
  canShowView?: () => boolean,
): EmbeddedViewsManager {
  const [embedErrors, setEmbedErrors] = useState<Record<string, string>>({});
  const [staleViewIds, setStaleViewIds] = useState<Record<string, true>>({});
  const [loadedViewIds, setLoadedViewIds] = useState<Record<string, true>>({});

  const canShowViewRef = useRef<() => boolean>(() => true);
  canShowViewRef.current = canShowView ?? (() => true);
  const applyPatchRef = useRef<(patch: EmbeddedViewsStatePatch) => void>(() => undefined);
  applyPatchRef.current = (patch) => {
    if (patch.embedErrors !== undefined) setEmbedErrors(patch.embedErrors);
    if (patch.staleViewIds !== undefined) setStaleViewIds(patch.staleViewIds);
    if (patch.loadedViewIds !== undefined) setLoadedViewIds(patch.loadedViewIds);
  };

  const controller = useMemo(
    () =>
      createEmbeddedViewsController({
        views,
        bridge,
        activePageRef,
        pendingFocusRef,
        toolsRef,
        resolveSlot: (pageId) => slotForPageId(pageId),
        resolveTool: (tools, pageId) => {
          const slot = slotForPageId(pageId);
          return slot ? toolForSlot(tools as readonly ToolEntry[], slot) : undefined;
        },
        viewIdForPage: (pageId) => viewIdForPageId(pageId),
        computeBounds: computeHostBounds,
        getSnapshotContext: () => ({
          theme: snapshotContextRef?.current.theme ?? "",
          windowFrame: snapshotContextRef?.current.windowFrame ?? "",
          locale: snapshotContextRef?.current.locale ?? "",
          dpr: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
        }),
        getViewportSize: () =>
          typeof window !== "undefined" ? { width: window.innerWidth, height: window.innerHeight } : null,
        canShowView: () => canShowViewRef.current(),
        onStateChange: (patch) => applyPatchRef.current(patch),
        formatViewError: (kind) =>
          kind === "gone"
            ? tr("sky.chrome.viewCrashed", "插件页面意外退出了，可以重新载入。")
            : tr("sky.chrome.viewUnresponsive", "插件页面暂时没有响应。可以稍等，或者重新载入。"),
      }),
    [views, bridge, activePageRef, pendingFocusRef, toolsRef],
  );

  useEffect(() => {
    if (!views) return;
    let resizeFrame = 0;
    const syncBoundsNow = () => {
      resizeFrame = 0;
      controller.syncVisibleBounds();
    };
    const syncBounds = () => {
      syncBoundsNow();
      if (!resizeFrame) resizeFrame = requestAnimationFrame(syncBoundsNow);
    };
    const workArea = document.getElementById("work-area");
    const observer =
      workArea && typeof ResizeObserver === "function" ? new ResizeObserver(syncBounds) : null;
    if (workArea && observer) observer.observe(workArea);
    window.addEventListener("resize", syncBounds);
    return () => {
      if (resizeFrame) cancelAnimationFrame(resizeFrame);
      observer?.disconnect();
      window.removeEventListener("resize", syncBounds);
    };
  }, [views, controller]);

  useLayoutEffect(() => {
    if (!views) return;
    let frame2 = 0;
    controller.syncVisibleBounds();
    const frame = requestAnimationFrame(() => {
      controller.syncVisibleBounds();
      frame2 = requestAnimationFrame(() => controller.syncVisibleBounds());
    });
    return () => {
      cancelAnimationFrame(frame);
      if (frame2) cancelAnimationFrame(frame2);
    };
  }, [views, staleViewIds, layoutKey, controller]);

  useEffect(() => {
    if (!bridge) return;
    return bridge.onEvent("shell.view.state", (raw) => controller.handleViewStateEvent(raw));
  }, [bridge, controller]);

  return useMemo(
    () => ({
      embedErrors,
      staleViewIds,
      loadedViewIds,
      setPageTurnInFlight: controller.setPageTurnInFlight,
      hideAll: controller.hideAll,
      dispatchFocusForPage: controller.dispatchFocusForPage,
      syncActive: controller.syncActive,
      reloadStaleView: controller.reloadStaleView,
      captureForTurn: controller.captureForTurn,
      invalidateSnapshots: controller.invalidateSnapshots,
      pruneStale: controller.pruneStale,
      retryView: controller.retryView,
    }),
    [embedErrors, staleViewIds, loadedViewIds, controller],
  );
}
