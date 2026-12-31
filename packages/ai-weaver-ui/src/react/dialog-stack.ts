import { createContext, useContext, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isBrowser } from "../html.js";

export const DIALOG_Z_BASE = 1200;
export const DIALOG_Z_STEP = 10;
export const ESCAPE_PRIORITY_POPOVER = 20;
export const ESCAPE_PRIORITY_SAVE_BAR = 10;

export const DIALOG_FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export const DialogNestingContext = createContext<object | null>(null);

export interface DialogStackEntryConfig {
  getLayerElement: () => HTMLElement | null;
  getDialogElement: () => HTMLElement | null;
  isBusy: () => boolean;
  onRequestClose: () => void;
  /** Prefer focusing inside body/autofocus before header chrome. */
  focusTarget?: () => HTMLElement | null;
  /** Stable per-dialog nesting token; ensures ancestors always sit below descendants even on simultaneous mount. */
  token?: object;
  parentToken?: object | null;
}

interface InternalEntry extends DialogStackEntryConfig {
  readonly id: number;
  previousFocus: HTMLElement | null;
}

interface EscapeInterceptor {
  readonly id: number;
  readonly priority: number;
  readonly getElement: () => HTMLElement | null;
  readonly onEscape: () => boolean;
}

export interface DialogStackSnapshot {
  readonly ids: readonly number[];
}

export interface DialogStackController {
  push(config: DialogStackEntryConfig): number;
  pop(id: number): void;
  sync(): void;
  isTop(id: number): boolean;
  topLayer(): HTMLElement | null;
  depthOf(id: number): number;
  zIndexFor(id: number): number;
  size(): number;
  overlayCount(): number;
  registerOverlay(): () => void;
  snapshot(): DialogStackSnapshot;
  subscribe(listener: () => void): () => void;
  registerEscapeInterceptor(
    getElement: () => HTMLElement | null,
    onEscape: () => boolean,
    priority?: number,
  ): () => void;
  dismissTop(): boolean;
  destroy(): void;
}

const SKIP_BODY_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "SVG", "TEMPLATE", "NOSCRIPT"]);

function isHtmlElement(value: unknown): value is HTMLElement {
  return Boolean(
    value &&
      typeof value === "object" &&
      "tagName" in value &&
      typeof (value as HTMLElement).focus === "function",
  );
}

function isExcludedBackgroundNode(el: HTMLElement): boolean {
  if (SKIP_BODY_TAGS.has(el.tagName)) return true;
  if (el.hasAttribute("data-dialog-stack-layer")) return true;
  if (el.hasAttribute("data-sp-toast-viewport")) return true;
  const cl = el.classList;
  return (
    cl.contains("sp-toast-viewport") ||
    cl.contains("sp-toast-region") ||
    cl.contains("paper-popover") ||
    cl.contains("sp-menu-list") ||
    cl.contains("sp-tooltip") ||
    cl.contains("paper-scroll-indicator") ||
    cl.contains("sp-scrollbar")
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.hasAttribute("disabled") || el.tabIndex < 0) return false;
    if (typeof el.closest === "function" && el.closest("[inert], [hidden]")) return false;
    return true;
  });
}

/** Moves focus relative to an anchor button inside an enclosing dialog (used when Tab closes a portaled menu). */
export function moveDialogFocusFromAnchor(anchor: HTMLElement | null, reverse: boolean): boolean {
  if (!anchor || typeof anchor.closest !== "function") return false;
  const dialog = anchor.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  if (!dialog) return false;
  const focusables = getFocusableElements(dialog);
  const idx = focusables.indexOf(anchor);
  if (idx < 0 || focusables.length === 0) return false;
  const next = focusables[(idx + (reverse ? -1 : 1) + focusables.length) % focusables.length];
  next.focus({ preventScroll: true });
  return true;
}

function setInert(el: HTMLElement, value: boolean): void {
  const target = el as HTMLElement & { inert?: boolean };
  if ("inert" in target) {
    target.inert = value;
  } else if (value) {
    el.setAttribute("inert", "");
  } else {
    el.removeAttribute("inert");
  }
}

function getInert(el: HTMLElement): boolean {
  const target = el as HTMLElement & { inert?: boolean };
  return "inert" in target ? Boolean(target.inert) : el.hasAttribute("inert");
}

function resolveBackgroundRoots(doc: Document, entries: readonly InternalEntry[]): HTMLElement[] {
  const layers = entries
    .map((e) => e.getLayerElement())
    .filter((el): el is HTMLElement => Boolean(el));
  const containsAnyLayer = (el: HTMLElement) => layers.some((layer) => el === layer || el.contains(layer));

  const explicit = Array.from(doc.querySelectorAll<HTMLElement>("[data-dialog-inert-root]")).filter(
    (el) => !isExcludedBackgroundNode(el) && !containsAnyLayer(el),
  );
  if (explicit.length > 0) return explicit;
  if (!doc.body) return [];
  return Array.from(doc.body.children).filter(
    (child): child is HTMLElement =>
      isHtmlElement(child) && !isExcludedBackgroundNode(child) && !containsAnyLayer(child),
  );
}

export function createDialogStack(docArg?: Document): DialogStackController {
  const getDoc = (): Document | null => docArg ?? (isBrowser() ? document : null);
  let nextId = 1;
  const entries: InternalEntry[] = [];
  const interceptors: EscapeInterceptor[] = [];
  const listeners = new Set<() => void>();
  const savedRootInert = new Map<HTMLElement, boolean>();
  let openOverlays = 0;
  let keyListenerBound = false;

  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Subscriber errors must not break dialog stack transitions.
      }
    }
  };

  const lockBackground = () => {
    const doc = getDoc();
    if (!doc || savedRootInert.size > 0) return;
    for (const root of resolveBackgroundRoots(doc, entries)) {
      savedRootInert.set(root, getInert(root));
      setInert(root, true);
    }
  };

  const unlockBackground = () => {
    for (const [root, prev] of savedRootInert.entries()) {
      setInert(root, prev);
    }
    savedRootInert.clear();
  };

  const sync = () => {
    if (entries.length === 0) {
      unlockBackground();
      return;
    }
    lockBackground();
    const topIndex = entries.length - 1;
    for (let i = 0; i < entries.length; i += 1) {
      const layer = entries[i].getLayerElement();
      if (!layer) continue;
      const isTop = i === topIndex;
      layer.style.zIndex = String(DIALOG_Z_BASE + i * DIALOG_Z_STEP);
      layer.dataset.stackDepth = String(i);
      layer.dataset.stackTop = isTop ? "true" : "false";
      setInert(layer, !isTop);
      if (isTop) {
        layer.removeAttribute("aria-hidden");
      } else {
        layer.setAttribute("aria-hidden", "true");
      }
    }
    if (typeof window !== "undefined" && typeof Event === "function") {
      window.dispatchEvent(new Event("sp-dialog-stack-change"));
    }
  };

  const runEscapeInterceptors = (topLayer: HTMLElement | null): boolean => {
    const ordered = [...interceptors].sort((a, b) => (b.priority - a.priority) || (b.id - a.id));
    for (const interceptor of ordered) {
      const el = interceptor.getElement();
      if (topLayer) {
        if (!el || !topLayer.contains(el)) continue;
      } else if (el && !el.isConnected) {
        continue;
      }
      if (el && typeof el.closest === "function" && el.closest("[hidden], [inert]")) {
        continue;
      }
      if (interceptor.onEscape()) {
        return true;
      }
    }
    return false;
  };

  const dismissTop = (): boolean => {
    const top = entries.length > 0 ? entries[entries.length - 1] : null;
    const topLayer = top?.getLayerElement() ?? top?.getDialogElement() ?? null;
    if (runEscapeInterceptors(topLayer)) return true;
    if (!top || top.isBusy()) return false;
    top.onRequestClose();
    return true;
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    const doc = getDoc();
    if (!doc || event.isComposing || event.keyCode === 229) return;

    if (event.key === "Escape") {
      const top = entries.length > 0 ? entries[entries.length - 1] : null;
      const topLayer = top?.getLayerElement() ?? top?.getDialogElement() ?? null;
      if (runEscapeInterceptors(topLayer)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (!top) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!top.isBusy()) top.onRequestClose();
      return;
    }

    if (event.key === "Tab" && entries.length > 0) {
      const active = doc.activeElement as HTMLElement | null;
      if (active && typeof active.closest === "function" && active.closest(".paper-popover, .sp-menu-list")) {
        return;
      }
      const top = entries[entries.length - 1];
      const dialog = top.getDialogElement() ?? top.getLayerElement();
      if (!dialog) return;
      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey) {
        if (!active || !dialog.contains(active) || active === first) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (!active || !dialog.contains(active) || active === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    }
  };

  const syncKeyListener = () => {
    const doc = getDoc();
    if (!doc) return;
    const needed = entries.length > 0 || interceptors.length > 0;
    if (needed && !keyListenerBound) {
      doc.addEventListener("keydown", handleKeyDown, true);
      keyListenerBound = true;
    } else if (!needed && keyListenerBound) {
      doc.removeEventListener("keydown", handleKeyDown, true);
      keyListenerBound = false;
    }
  };

  const focusTopEntry = (entry: InternalEntry) => {
    const doc = getDoc();
    const dialog = entry.getDialogElement() ?? entry.getLayerElement();
    if (!doc || !dialog) return;
    const active = doc.activeElement;
    if (isHtmlElement(active) && active !== doc.body && dialog.contains(active)) return;
    const explicit = entry.focusTarget?.();
    if (explicit && !explicit.hasAttribute("disabled") && !explicit.closest?.("[inert], [hidden]")) {
      explicit.focus({ preventScroll: true });
      return;
    }
    const autofocus = dialog.querySelector<HTMLElement>("[data-drawer-autofocus]:not(:disabled)");
    if (autofocus && !autofocus.closest?.("[inert], [hidden]")) {
      autofocus.focus({ preventScroll: true });
      return;
    }
    const focusables = getFocusableElements(dialog);
    (focusables[0] ?? dialog).focus({ preventScroll: true });
  };

  const isDescendantOf = (candidate: InternalEntry, ancestorToken: object): boolean => {
    let parent = candidate.parentToken;
    let remaining = entries.length;
    while (parent && remaining-- > 0) {
      if (parent === ancestorToken) return true;
      const owner = entries.find((item) => item.token === parent);
      parent = owner?.parentToken ?? null;
    }
    return false;
  };

  const push = (config: DialogStackEntryConfig): number => {
    const doc = getDoc();
    const active = doc?.activeElement;
    let previousFocus =
      isHtmlElement(active) && active !== doc?.body ? active : null;
    const id = nextId++;
    const entry: InternalEntry = { ...config, id, previousFocus };

    let insertAt = entries.length;
    if (entry.token) {
      const firstDescendant = entries.findIndex((item) => isDescendantOf(item, entry.token!));
      if (firstDescendant >= 0) {
        insertAt = firstDescendant;
        const descendant = entries[firstDescendant];
        if (descendant.previousFocus) {
          const dLayer = descendant.getLayerElement();
          const dDialog = descendant.getDialogElement();
          if (previousFocus && (dLayer?.contains(previousFocus) || dDialog?.contains(previousFocus))) {
            entry.previousFocus = descendant.previousFocus;
            descendant.previousFocus = null;
          }
        }
      }
    }

    entries.splice(insertAt, 0, entry);
    sync();
    syncKeyListener();
    if (entries[entries.length - 1] === entry) {
      focusTopEntry(entry);
    }
    notify();
    return id;
  };

  const pop = (id: number): void => {
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const [removed] = entries.splice(idx, 1);
    const poppedLayer = removed.getLayerElement();
    const poppedDialog = removed.getDialogElement();
    const doc = getDoc();
    const active = doc?.activeElement;
    const focusInsideOrLost =
      !active ||
      active === doc?.body ||
      Boolean(poppedLayer?.contains(active)) ||
      Boolean(poppedDialog?.contains(active));

    sync();
    syncKeyListener();

    const prev = removed.previousFocus;
    removed.previousFocus = null;
    if (focusInsideOrLost && prev && prev.isConnected && prev !== doc?.body && !prev.closest?.("[inert], [hidden]")) {
      const restorePrev = () => {
        if (!prev.isConnected || prev.closest?.("[inert], [hidden]")) return;
        const cur = doc?.activeElement;
        const stillPoppedOrLost =
          !cur ||
          cur === doc?.body ||
          Boolean(poppedLayer?.contains(cur)) ||
          Boolean(poppedDialog?.contains(cur));
        if (stillPoppedOrLost) {
          prev.focus({ preventScroll: true });
        }
      };
      if (typeof prev.getBoundingClientRect === "function") prev.getBoundingClientRect();
      restorePrev();
      if (typeof queueMicrotask === "function") queueMicrotask(restorePrev);
    } else if (focusInsideOrLost && entries.length > 0) {
      const nextTop = entries[entries.length - 1];
      focusTopEntry(nextTop);
      if (typeof queueMicrotask === "function") {
        queueMicrotask(() => {
          if (entries[entries.length - 1] === nextTop) focusTopEntry(nextTop);
        });
      }
    }
    notify();
  };

  const depthOf = (id: number) => entries.findIndex((e) => e.id === id);
  const isTop = (id: number) => entries.length > 0 && entries[entries.length - 1].id === id;
  const topLayer = (): HTMLElement | null => {
    if (entries.length === 0) return null;
    const top = entries[entries.length - 1];
    return top.getLayerElement() ?? top.getDialogElement() ?? null;
  };
  const zIndexFor = (id: number) => {
    const depth = depthOf(id);
    return DIALOG_Z_BASE + Math.max(0, depth) * DIALOG_Z_STEP;
  };

  const registerEscapeInterceptor = (
    getElement: () => HTMLElement | null,
    onEscape: () => boolean,
    priority = 0,
  ): (() => void) => {
    const id = nextId++;
    interceptors.push({ id, priority, getElement, onEscape });
    syncKeyListener();
    return () => {
      const idx = interceptors.findIndex((item) => item.id === id);
      if (idx >= 0) interceptors.splice(idx, 1);
      syncKeyListener();
    };
  };

  const registerOverlay = (): (() => void) => {
    let released = false;
    openOverlays += 1;
    notify();
    return () => {
      if (released) return;
      released = true;
      openOverlays = Math.max(0, openOverlays - 1);
      notify();
    };
  };

  const destroy = () => {
    entries.length = 0;
    interceptors.length = 0;
    openOverlays = 0;
    unlockBackground();
    syncKeyListener();
    listeners.clear();
  };

  return {
    push,
    pop,
    sync,
    isTop,
    topLayer,
    depthOf,
    zIndexFor,
    size: () => entries.length,
    overlayCount: () => openOverlays,
    registerOverlay,
    snapshot: () => ({ ids: entries.map((e) => e.id) }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    registerEscapeInterceptor,
    dismissTop,
    destroy,
  };
}

export const dialogStack: DialogStackController = createDialogStack();

export interface UseDialogStackOptions {
  open: boolean;
  mounted: boolean;
  /** Whether the owning SurfaceScope is active; defaults to true. Inactive scopes leave the stack without unmounting. */
  active?: boolean;
  layerRef: RefObject<HTMLElement | null>;
  dialogRef: RefObject<HTMLElement | null>;
  busy?: boolean;
  onRequestClose: () => void;
  focusTarget?: () => HTMLElement | null;
}

export interface UseDialogStackState {
  readonly isTop: boolean;
  readonly depth: number;
  readonly zIndex: number;
  readonly token: object;
}

export function useDialogStackEntry({
  open,
  mounted,
  active = true,
  layerRef,
  dialogRef,
  busy = false,
  onRequestClose,
  focusTarget,
}: UseDialogStackOptions): UseDialogStackState {
  const parentToken = useContext(DialogNestingContext);
  const tokenRef = useRef<object | null>(null);
  if (!tokenRef.current) tokenRef.current = {};
  const token = tokenRef.current;

  const onCloseRef = useRef(onRequestClose);
  onCloseRef.current = onRequestClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const focusTargetRef = useRef(focusTarget);
  focusTargetRef.current = focusTarget;
  const entryIdRef = useRef<number | null>(null);
  const [state, setState] = useState<{ isTop: boolean; depth: number; zIndex: number }>({
    isTop: true,
    depth: 0,
    zIndex: DIALOG_Z_BASE,
  });

  useLayoutEffect(() => {
    if (!open || !mounted || !active) return;
    const id = dialogStack.push({
      getLayerElement: () => layerRef.current,
      getDialogElement: () => dialogRef.current,
      isBusy: () => busyRef.current,
      onRequestClose: () => onCloseRef.current(),
      focusTarget: () => focusTargetRef.current?.() ?? null,
      token,
      parentToken,
    });
    entryIdRef.current = id;

    const refresh = () => {
      const depth = dialogStack.depthOf(id);
      if (depth < 0) return;
      const isTop = dialogStack.isTop(id);
      const zIndex = DIALOG_Z_BASE + depth * DIALOG_Z_STEP;
      setState((prev) =>
        prev.isTop === isTop && prev.depth === depth && prev.zIndex === zIndex
          ? prev
          : { isTop, depth, zIndex },
      );
    };
    refresh();
    const unsub = dialogStack.subscribe(refresh);

    return () => {
      unsub();
      if (entryIdRef.current === id) entryIdRef.current = null;
      dialogStack.pop(id);
    };
  }, [open, mounted, active, layerRef, dialogRef, token, parentToken]);

  return { ...state, token };
}

export interface UseOverlayFocusAndEscapeOptions {
  open: boolean;
  /** Container of the overlay surface (may be null when rendered inside an isolated native WebContentsView). */
  containerRef: RefObject<HTMLElement | null>;
  /** Called when the user presses Escape while no blocking modal sits above this overlay. */
  onRequestClose: () => void;
  /** Move focus to the first focusable descendant inside `containerRef` when opened (default true). */
  autoFocus?: boolean;
  /** Escape interceptor priority inside `dialogStack` (default `ESCAPE_PRIORITY_POPOVER`). */
  priority?: number;
}

/**
 * Shared focus + Escape hook for lightweight non-modal overlays (e.g. Notification Center in
 * both DOM fallback and standalone Electron WebContentsView) backed by `dialogStack` and
 * `DIALOG_FOCUSABLE_SELECTOR`.
 */
export function useOverlayFocusAndEscape({
  open,
  containerRef,
  onRequestClose,
  autoFocus = true,
  priority = ESCAPE_PRIORITY_POPOVER,
}: UseOverlayFocusAndEscapeOptions): void {
  const onCloseRef = useRef(onRequestClose);
  onCloseRef.current = onRequestClose;

  useLayoutEffect(() => {
    if (!open) return;
    let rafId: number | null = null;
    if (autoFocus) {
      const focusInside = () => {
        const container = containerRef.current;
        if (!container) return;
        const focusables = getFocusableElements(container);
        (focusables[0] ?? container).focus({ preventScroll: true });
      };
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(focusInside);
      } else {
        focusInside();
      }
    }
    const unregEsc = dialogStack.registerEscapeInterceptor(
      () => containerRef.current,
      () => {
        onCloseRef.current();
        return true;
      },
      priority,
    );
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      unregEsc();
    };
  }, [open, containerRef, autoFocus, priority]);
}
