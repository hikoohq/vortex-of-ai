import {
  ONBOARDING_ACTIONS,
  type EmbeddedViewBounds, type ShellFocusPayload, type ShellMainSection, type ShellViewsBridge, type UiBridge,
} from "@hikoo-core/ai-law-contracts";
import type { BookPageFaceImage, BookPageTurnPlan } from "@hikoo-core/ai-weaver-ui";

export interface EmbeddedToolEntry {
  id: string;
  embeddedUrl?: string;
}

export interface EmbeddedSlotDescriptor {
  pageId: string;
  kind: string;
  section?: ShellMainSection;
  viewParam?: string;
}

export interface EmbeddedViewsStatePatch {
  embedErrors?: Record<string, string>;
  staleViewIds?: Record<string, true>;
  loadedViewIds?: Record<string, true>;
}

export interface PageSnapshotContext {
  theme: string;
  windowFrame: string;
  locale: string;
  dpr?: number;
}

export interface EmbeddedViewsControllerDeps {
  views: ShellViewsBridge | null;
  bridge: UiBridge | null;
  activePageRef: { current: string };
  pendingFocusRef: { current: ShellFocusPayload | null };
  toolsRef?: { current: readonly EmbeddedToolEntry[] };
  resolveSlot(pageId: string): EmbeddedSlotDescriptor | undefined;
  resolveTool(tools: readonly EmbeddedToolEntry[], pageId: string): EmbeddedToolEntry | undefined;
  viewIdForPage(pageId: string): string;
  computeBounds(pageId: string): EmbeddedViewBounds | null;
  getSnapshotContext?(): PageSnapshotContext | null;
  getViewportSize?(): { width: number; height: number } | null;
  /** Maximum total dataUrl byte budget for the in-memory page snapshot LRU cache (default 64 MiB). */
  maxSnapshotCacheBytes?: number;
  onStateChange(patch: EmbeddedViewsStatePatch): void;
  formatViewError(kind: "gone" | "unresponsive"): string;
}

export interface EmbeddedViewsController {
  setPageTurnInFlight(value: boolean): void;
  hideAll(): Promise<void>;
  dispatchFocusForPage(pageId: string, focus?: ShellFocusPayload): Promise<boolean>;
  syncActive(pageId: string, tools: readonly EmbeddedToolEntry[]): Promise<void>;
  reloadStaleView(pageId: string, tools: readonly EmbeddedToolEntry[]): Promise<void>;
  captureForTurn(plan: BookPageTurnPlan, rect: EmbeddedViewBounds):
    Promise<{ images: Record<string, BookPageFaceImage>; cancelAnimation?: boolean }>;
  invalidateSnapshots(pageId?: string): void;
  pruneStale(tools: readonly EmbeddedToolEntry[]): Promise<void>;
  retryView(pageId: string, tools: readonly EmbeddedToolEntry[]): Promise<void>;
  syncVisibleBounds(): void;
  handleViewStateEvent(raw: unknown): void;
  getVisibleViewId(): string | null;
  getMountedViewIds(): string[];
}

const stripHash = (url: string) => url.split("#", 1)[0];
const flags = (keys: Iterable<string>): Record<string, true> => Object.fromEntries([...keys].map(key => [key, true]));
const focusKeys = ["workspaceId", "secretaryId", "tab", "itemId", "intentId", "intentVersion", "intentCommit", "action", "returnPageId", "selectedHarnessId"] as const;

function mountUrl(rawUrl: string, section?: ShellMainSection, focus?: ShellFocusPayload, viewParam?: string): string {
  const params = new URLSearchParams();
  if (section) params.set("section", section);
  if (viewParam) params.set("view", viewParam);
  for (const key of focusKeys) {
    const value = focus?.[key];
    if (value) params.set(key, value);
  }
  if (focus?.companionScenarioRef) {
    params.set("companionScenarioRef", JSON.stringify(focus.companionScenarioRef));
  }
  return params.size ? `${stripHash(rawUrl)}#embedded?${params}` : rawUrl;
}

function reclaimHash(hash: string): string {
  const prefix = hash.startsWith("#embedded?") ? "#embedded?" : "#";
  const params = new URLSearchParams(hash.slice(prefix.length));
  const tab = params.get("tab");
  const action = params.get("action");
  const onboarding = ONBOARDING_ACTIONS.some((item) => item === action);
  if (tab === "resume-seat") {
    const memberId = params.get("itemId");
    if (memberId && !params.has("memberId")) params.set("memberId", memberId);
    for (const key of ["tab", "itemId", "intentId", "intentVersion", "intentCommit"]) params.delete(key);
  } else if (tab === "publish" || tab === "evaluate") {
    for (const key of ["tab", "action", "itemId", "intentId", "intentVersion", "intentCommit", "returnPageId", "workspaceId", "secretaryId", "companionScenarioRef"]) {
      params.delete(key);
    }
  } else if (!onboarding && (action || !params.has("selectedHarnessId"))) {
    return hash;
  }
  if (onboarding) {
    params.delete("action");
    params.delete("selectedHarnessId");
  } else if (!action) {
    params.delete("selectedHarnessId");
  }
  return params.size ? prefix + params : "";
}

export const DEFAULT_SNAPSHOT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_CACHE_ENTRIES = 6;

export function createEmbeddedViewsController(deps: EmbeddedViewsControllerDeps): EmbeddedViewsController {
  const { views, bridge, activePageRef, pendingFocusRef, toolsRef, resolveSlot, resolveTool,
    viewIdForPage, computeBounds, getSnapshotContext, getViewportSize,
    maxSnapshotCacheBytes = DEFAULT_SNAPSHOT_CACHE_MAX_BYTES, onStateChange, formatViewError } = deps;
  const mountedViews = new Map<string, { pluginId: string; baseUrl: string; section?: ShellMainSection }>();
  const mountingViews = new Map<string, Promise<void>>();
  const lastBounds = new Map<string, EmbeddedViewBounds>();
  const staleViews = new Map<string, string>();
  const loaded = new Set<string>();
  const hung = new Set<string>();
  const errors = new Map<string, string>();
  const reclaimedHashes = new Map<string, string>();
  const snapshotCache = new Map<string, { image: BookPageFaceImage; bytes: number }>();
  const pageCaptureSeq = new Map<string, number>();
  let snapshotCachedBytes = 0;
  let snapshotContextKey = "";
  let snapshotEpoch = 0;
  let visibleViewId: string | null = null;
  let visiblePageId: string | null = null;
  let pageTurnInFlight = false;

  const focusFor = (pageId: string) =>
    pendingFocusRef.current?.pageId === pageId ? pendingFocusRef.current : undefined;
  const slotSection = (slot?: EmbeddedSlotDescriptor) => slot?.kind === "main-section" ? slot.section : undefined;
  const isEmbeddedSlot = (slot?: EmbeddedSlotDescriptor) =>
    slot?.kind === "main-section" || slot?.kind === "plugin";

  function bumpPageCaptureSeq(pageId: string): number {
    const next = (pageCaptureSeq.get(pageId) ?? 0) + 1;
    pageCaptureSeq.set(pageId, next);
    return next;
  }

  function deleteCachedSnapshot(pageId: string): void {
    const existing = snapshotCache.get(pageId);
    if (!existing) return;
    snapshotCache.delete(pageId);
    snapshotCachedBytes = Math.max(0, snapshotCachedBytes - existing.bytes);
  }

  function clearSnapshotCache(): void {
    snapshotEpoch += 1;
    snapshotCache.clear();
    snapshotCachedBytes = 0;
  }

  function invalidateSnapshots(pageId?: string): void {
    if (pageId) {
      bumpPageCaptureSeq(pageId);
      deleteCachedSnapshot(pageId);
    } else {
      clearSnapshotCache();
    }
  }

  function invalidateSnapshotsForViewId(viewId: string): void {
    const candidatePages = new Set([...snapshotCache.keys(), ...pageCaptureSeq.keys()]);
    for (const pageId of candidatePages) {
      if (viewIdForPage(pageId) === viewId) {
        bumpPageCaptureSeq(pageId);
        deleteCachedSnapshot(pageId);
      }
    }
  }

  function syncSnapshotContext(rect: EmbeddedViewBounds): void {
    const ctx = getSnapshotContext?.();
    const key = [
      ctx?.theme ?? "",
      ctx?.windowFrame ?? "",
      ctx?.locale ?? "",
      Math.round(rect.width),
      Math.round(rect.height),
      Math.round((ctx?.dpr ?? 1) * 100),
    ].join("|");
    if (key !== snapshotContextKey) {
      clearSnapshotCache();
      snapshotContextKey = key;
    }
  }

  function rememberSnapshot(pageId: string, image: BookPageFaceImage): void {
    deleteCachedSnapshot(pageId);
    const bytes = image.dataUrl.length;
    if (bytes > maxSnapshotCacheBytes || maxSnapshotCacheBytes <= 0) return;
    while (
      snapshotCache.size >= MAX_SNAPSHOT_CACHE_ENTRIES ||
      snapshotCachedBytes + bytes > maxSnapshotCacheBytes
    ) {
      const oldest = snapshotCache.keys().next().value;
      if (oldest === undefined) break;
      deleteCachedSnapshot(oldest);
    }
    snapshotCache.set(pageId, { image, bytes });
    snapshotCachedBytes += bytes;
  }

  function inwardCaptureRect(rect: EmbeddedViewBounds): EmbeddedViewBounds | null {
    const viewport = getViewportSize?.();
    const left = Math.max(0, Math.ceil(rect.x));
    const top = Math.max(0, Math.ceil(rect.y));
    const maxRight = viewport ? Math.floor(viewport.width) : Infinity;
    const maxBottom = viewport ? Math.floor(viewport.height) : Infinity;
    const right = Math.min(maxRight, Math.floor(rect.x + rect.width));
    const bottom = Math.min(maxBottom, Math.floor(rect.y + rect.height));
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0) return null;
    return { x: left, y: top, width, height };
  }

  function markLoaded(id: string, value: boolean): void {
    if (loaded.has(id) === value) return;
    if (value) loaded.add(id); else loaded.delete(id);
    onStateChange({ loadedViewIds: flags(loaded) });
  }
  function markStale(id: string, baseUrl?: string): void {
    if (staleViews.get(id) === baseUrl) return;
    if (baseUrl) staleViews.set(id, baseUrl); else staleViews.delete(id);
    onStateChange({ staleViewIds: flags(staleViews.keys()) });
  }
  function setError(id: string, message?: string): void {
    if (errors.get(id) === message) return;
    if (message !== undefined) errors.set(id, message); else errors.delete(id);
    onStateChange({ embedErrors: Object.fromEntries(errors) });
  }

  async function applyBounds(id: string, bounds: EmbeddedViewBounds): Promise<void> {
    const prev = lastBounds.get(id);
    if (prev?.x === bounds.x && prev.y === bounds.y && prev.width === bounds.width && prev.height === bounds.height) return;
    lastBounds.set(id, bounds);
    await views?.setBounds(id, bounds).catch(() => undefined);
  }
  function forgetVisible(id: string): boolean {
    if (visibleViewId !== id) return false;
    visibleViewId = visiblePageId = null;
    return true;
  }
  function forgetView(id: string): void {
    mountingViews.delete(id);
    mountedViews.delete(id);
    lastBounds.delete(id);
    invalidateSnapshotsForViewId(id);
    forgetVisible(id);
    markLoaded(id, false);
    markStale(id);
  }
  async function disposeView(id: string): Promise<void> {
    forgetView(id);
    await views?.dispose(id).catch(() => undefined);
  }
  async function hideView(id: string): Promise<void> {
    if (staleViews.has(id)) return disposeView(id);
    forgetVisible(id);
    await views?.hide(id).catch(() => undefined);
  }
  async function hideAll(): Promise<void> {
    await Promise.all([...mountedViews.keys()].map(hideView));
  }

  async function dispatchFocusForPage(pageId: string, focus?: ShellFocusPayload): Promise<boolean> {
    const slot = resolveSlot(pageId);
    if (!slot || !isEmbeddedSlot(slot) || !bridge) {
      if (focus && pendingFocusRef.current === focus) pendingFocusRef.current = null;
      return false;
    }
    const targetViewId = viewIdForPage(pageId);
    const mounted = mountedViews.get(targetViewId);
    if (!mounted || visibleViewId !== targetViewId || visiblePageId !== pageId || pageTurnInFlight || activePageRef.current !== pageId) {
      if (focus) pendingFocusRef.current = focus;
      return false;
    }
    const section = focus?.section ?? slotSection(slot);
    if (slot.kind === "main-section" && section) mounted.section = section;
    if (focus) {
      if (pendingFocusRef.current === focus) pendingFocusRef.current = null;
      await bridge.invoke("shell.dispatchFocus", {
        ...focus,
        pageId: slot.pageId,
        targetViewId,
        ...(section && { section }),
      }).catch(() => undefined);
    } else if (slot.kind === "main-section" && section) {
      await bridge.invoke("shell.setMainSection", { section }).catch(() => undefined);
    }
    return true;
  }

  async function ensureView(pageId: string, tool: EmbeddedToolEntry, showNow: boolean, forceReload = false): Promise<void> {
    if (!views || !tool.embeddedUrl) return;
    const rawUrl = tool.embeddedUrl, baseUrl = stripHash(rawUrl);
    const viewId = viewIdForPage(pageId), slot = resolveSlot(pageId);
    const existing = mountedViews.get(viewId);
    if (existing && existing.baseUrl !== baseUrl) {
      if (!forceReload && visibleViewId === viewId) {
        markStale(viewId, baseUrl);
        return;
      }
      await disposeView(viewId);
    } else if (existing) markStale(viewId);

    if (!mountedViews.has(viewId)) {
      let pending = mountingViews.get(viewId);
      if (!pending) {
        const focus = focusFor(pageId), section = focus?.section ?? slotSection(slot);
        const hash = focus ? undefined : reclaimedHashes.get(viewId);
        const url = hash ? baseUrl + hash : mountUrl(rawUrl, section, focus, slot?.viewParam);
        const bounds = computeBounds(pageId) ?? { x: 0, y: 0, width: 0, height: 0 };
        const mount = views.mount({ id: viewId, url, pluginId: tool.id, bounds, visible: false }).then(() => {
          if (mountingViews.get(viewId) !== mount) return;
          if (focus?.tab === "resume-seat" && pendingFocusRef.current === focus) pendingFocusRef.current = null;
          lastBounds.set(viewId, bounds);
          mountedViews.set(viewId, { pluginId: tool.id, baseUrl, section: slot?.kind === "main-section" ? section : undefined });
          reclaimedHashes.delete(viewId);
        }).finally(() => {
          if (mountingViews.get(viewId) === mount) mountingViews.delete(viewId);
        });
        mountingViews.set(viewId, mount);
        pending = mount;
      }
      await pending;
    }
    const mounted = mountedViews.get(viewId);
    if (!mounted) return;

    const isCurrentTarget = () => showNow && !pageTurnInFlight && activePageRef.current === pageId &&
      viewIdForPage(pageId) === viewId &&
      !hung.has(viewId) && mountedViews.get(viewId) === mounted;
    if (!isCurrentTarget()) {
      if (!hung.has(viewId) && mountedViews.get(viewId) === mounted) markLoaded(viewId, true);
      return;
    }
    const bounds = computeBounds(pageId);
    if (bounds) await applyBounds(viewId, bounds);
    for (const other of [...mountedViews.keys()]) {
      if (!isCurrentTarget()) return;
      if (other !== viewId) await hideView(other);
    }
    if (!isCurrentTarget()) return;
    await views.show(viewId);
    if (!isCurrentTarget()) {
      if (pageTurnInFlight || viewIdForPage(activePageRef.current) !== viewId) await hideView(viewId);
      return;
    }
    visibleViewId = viewId;
    visiblePageId = pageId;
    markLoaded(viewId, true);
    const focus = focusFor(pageId);
    if (focus || (slot?.kind === "main-section" && mounted.section !== slot.section)) {
      await dispatchFocusForPage(pageId, focus);
    }
  }

  async function syncActive(pageId: string, tools: readonly EmbeddedToolEntry[]): Promise<void> {
    if (pageTurnInFlight || activePageRef.current !== pageId) return;
    void bridge?.invoke("shell.setBookmarkPage", { pageId }).catch(() => undefined);
    const embedded = isEmbeddedSlot(resolveSlot(pageId));
    const tool = embedded ? resolveTool(tools, pageId) : undefined;
    if (!tool?.embeddedUrl) {
      if ((!embedded || tools.length) && focusFor(pageId)) pendingFocusRef.current = null;
      return hideAll();
    }
    const id = viewIdForPage(pageId);
    if (visibleViewId && visibleViewId !== id) await hideView(visibleViewId);
    if (pageTurnInFlight || activePageRef.current !== pageId) return;
    try {
      await ensureView(pageId, tool, true);
      if (!hung.has(id)) setError(id);
    } catch (error) {
      if (visibleViewId === id && activePageRef.current === pageId) await hideView(id);
      setError(id, error instanceof Error ? error.message : String(error));
    }
  }
  async function reloadStaleView(pageId: string, tools: readonly EmbeddedToolEntry[]): Promise<void> {
    if (!isEmbeddedSlot(resolveSlot(pageId))) return;
    const id = viewIdForPage(pageId), tool = resolveTool(tools, pageId);
    if (!tool?.embeddedUrl) return disposeView(id);
    try {
      await ensureView(pageId, tool, activePageRef.current === pageId, true);
      setError(id);
    } catch (error) {
      setError(id, error instanceof Error ? error.message : String(error));
    }
  }
  async function retryView(pageId: string, tools: readonly EmbeddedToolEntry[]): Promise<void> {
    const id = viewIdForPage(pageId);
    hung.delete(id);
    setError(id);
    await disposeView(id);
    await syncActive(pageId, tools);
  }
  async function captureForTurn(plan: BookPageTurnPlan, rect: EmbeddedViewBounds) {
    pageTurnInFlight = true;
    syncSnapshotContext(rect);
    const images: Record<string, BookPageFaceImage> = {};
    const leavingPageId = plan.ids[0];
    const targetPageId = plan.targetId;
    const startEpoch = snapshotEpoch;
    const startContextKey = snapshotContextKey;
    const startCaptureSeq = bumpPageCaptureSeq(leavingPageId);
    const isCaptureStillValid = () =>
      snapshotEpoch === startEpoch &&
      snapshotContextKey === startContextKey &&
      pageCaptureSeq.get(leavingPageId) === startCaptureSeq;

    // 1. Opportunistically reuse cached bitmap for target page (never block to capture target).
    const cachedTarget = snapshotCache.get(targetPageId)?.image;
    if (cachedTarget) {
      rememberSnapshot(targetPageId, cachedTarget);
      if (!plan.forward || isEmbeddedSlot(resolveSlot(targetPageId))) {
        images[targetPageId] = cachedTarget;
      }
    }

    // 2. Capture ONLY the currently visible leaving page (embedded WebContentsView or native shell DOM).
    if (views && visiblePageId === leavingPageId && visibleViewId && mountedViews.has(visibleViewId)) {
      const shot = await views.capture(visibleViewId).catch(() => null);
      if (!shot?.dataUrl || !isCaptureStillValid()) return { images: {}, cancelAnimation: true };
      const bounds = computeBounds(leavingPageId);
      const face: BookPageFaceImage = {
        dataUrl: shot.dataUrl,
        width: shot.bounds?.width ?? shot.width,
        height: shot.bounds?.height ?? shot.height,
        offsetX: bounds ? bounds.x - rect.x : 0,
        offsetY: bounds ? bounds.y - rect.y : 0,
      };
      images[leavingPageId] = face;
      rememberSnapshot(leavingPageId, face);
      return { images };
    }

    if (bridge?.capturePage) {
      const captureRect = inwardCaptureRect(rect);
      if (!captureRect) return { images, cancelAnimation: true };
      const shot = await bridge.capturePage(captureRect).catch(() => null);
      if (!shot?.dataUrl || !isCaptureStillValid()) return { images: {}, cancelAnimation: true };
      const face: BookPageFaceImage = {
        dataUrl: shot.dataUrl,
        width: shot.bounds?.width ?? shot.width,
        height: shot.bounds?.height ?? shot.height,
        offsetX: (shot.bounds?.x ?? captureRect.x) - rect.x,
        offsetY: (shot.bounds?.y ?? captureRect.y) - rect.y,
      };
      images[leavingPageId] = face;
      // Avoid caching transient native loading/error placeholders for unloaded embedded plugin slots.
      if (!isEmbeddedSlot(resolveSlot(leavingPageId))) {
        rememberSnapshot(leavingPageId, face);
      }
      return { images };
    }

    return { images };
  }
  async function pruneStale(tools: readonly EmbeddedToolEntry[]): Promise<void> {
    for (const [id, mounted] of mountedViews) {
      const url = tools.find(tool => tool.id === mounted.pluginId)?.embeddedUrl;
      const nextBase = url && stripHash(url);
      if (!nextBase || (nextBase !== mounted.baseUrl && visibleViewId !== id)) await disposeView(id);
      else markStale(id, nextBase !== mounted.baseUrl ? nextBase : undefined);
    }
  }
  function syncVisibleBounds(): void {
    if (pageTurnInFlight || !visibleViewId || !visiblePageId ||
        visiblePageId !== activePageRef.current || viewIdForPage(visiblePageId) !== visibleViewId) return;
    const bounds = computeBounds(visiblePageId);
    if (bounds) void applyBounds(visibleViewId, bounds);
  }
  function handleViewStateEvent(raw: unknown): void {
    const event = raw as { id?: unknown; state?: unknown; hash?: unknown } | null;
    if (typeof event?.id !== "string" || !event.id) return;
    const id = event.id;
    if (event.state === "gone" || event.state === "reclaimed") {
      hung.delete(id);
      forgetView(id);
      if (event.state === "gone") setError(id, formatViewError("gone"));
      else if (typeof event.hash === "string" && event.hash.startsWith("#")) reclaimedHashes.set(id, reclaimHash(event.hash));
    } else if (event.state === "unresponsive") {
      hung.add(id);
      if (forgetVisible(id)) void views?.hide(id).catch(() => undefined);
      markLoaded(id, false);
      setError(id, formatViewError("unresponsive"));
    } else if (event.state === "responsive" && hung.delete(id)) {
      setError(id);
      const page = activePageRef.current;
      if (viewIdForPage(page) === id && toolsRef) void syncActive(page, toolsRef.current);
    }
  }

  return {
    setPageTurnInFlight: (value) => { pageTurnInFlight = value; },
    hideAll, dispatchFocusForPage, syncActive, reloadStaleView, captureForTurn, invalidateSnapshots, pruneStale, retryView,
    syncVisibleBounds, handleViewStateEvent,
    getVisibleViewId: () => visibleViewId,
    getMountedViewIds: () => [...mountedViews.keys()],
  };
}
