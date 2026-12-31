import { isBrowser } from "./html.js";

/**
 * Project-wide overlay scrollbars. Native scrollbars are hidden everywhere
 * (they take no layout space), and the scroll container under the pointer or
 * being scrolled gets a thin paper-ink thumb drawn on top of its edge. The
 * track is fully transparent; only the thumb is painted. Scrolling itself
 * (wheel, touch, keyboard) stays native.
 *
 * Opt out per element with `data-sp-scrollbar="none"`.
 */
export interface OverlayScrollbarsController {
  refresh(): void;
  destroy(): void;
}

export interface OverlayScrollbarsOptions {
  /** Hide the thumb after this much idle time (ms). Default 1100. */
  idleMs?: number;
}

type Axis = "y" | "x";

interface Bar {
  axis: Axis;
  track: HTMLDivElement;
  thumb: HTMLDivElement;
}

const NOOP: OverlayScrollbarsController = { refresh() {}, destroy() {} };
const EDGE = 14;
let shared: { users: number; controller: OverlayScrollbarsController } | null = null;

function isDocumentHidden(): boolean {
  return document.visibilityState === "hidden";
}

function hasLayoutBox(el: Element): boolean {
  if (!el.isConnected) return false;
  if (el === document.scrollingElement) return true;
  return el.getClientRects().length > 0;
}

function isOccludedByModal(el: Element): boolean {
  if (typeof el.closest === "function" && el.closest("[inert]")) return true;
  const topModal = document.querySelector<HTMLElement>(
    '[data-dialog-stack-layer="true"][data-stack-top="true"]:not([hidden])',
  );
  return Boolean(topModal && !topModal.contains(el));
}

function scrollableOn(el: Element, axis: Axis): boolean {
  if (isDocumentHidden() || !el.isConnected) return false;
  const root = document.scrollingElement;
  if (el === root) {
    return axis === "y"
      ? root.scrollHeight > root.clientHeight + 1
      : root.scrollWidth > root.clientWidth + 1;
  }
  if (el.getClientRects().length === 0) return false;
  const hasOverflow =
    axis === "y"
      ? el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1
      : el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1;
  if (!hasOverflow) return false;
  const style = getComputedStyle(el);
  const overflow = axis === "y" ? style.overflowY : style.overflowX;
  return overflow === "auto" || overflow === "scroll";
}

function viewportRect(el: Element): DOMRect {
  if (el === document.scrollingElement) {
    return new DOMRect(0, 0, document.documentElement.clientWidth, window.innerHeight);
  }
  const r = el.getBoundingClientRect();
  const left = Math.max(0, r.left);
  const top = Math.max(0, r.top);
  const right = Math.min(document.documentElement.clientWidth, r.right);
  const bottom = Math.min(window.innerHeight, r.bottom);
  return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}

export function initOverlayScrollbars(options: OverlayScrollbarsOptions = {}): OverlayScrollbarsController {
  if (!isBrowser()) return NOOP;
  if (shared) {
    shared.users += 1;
    let released = false;
    const current = shared;
    return {
      refresh: () => current.controller.refresh(),
      destroy: () => {
        if (released) return;
        released = true;
        current.users -= 1;
        if (current.users <= 0) current.controller.destroy();
      },
    };
  }

  const idleMs = options.idleMs ?? 1100;
  const rootEl = document.documentElement;
  rootEl.dataset.spScrollbars = "overlay";

  const makeBar = (axis: Axis): Bar => {
    const track = document.createElement("div");
    track.className = `sp-scrollbar sp-scrollbar--${axis}`;
    track.setAttribute("aria-hidden", "true");
    const thumb = document.createElement("div");
    thumb.className = "sp-scrollbar-thumb";
    track.append(thumb);
    document.body.append(track);
    return { axis, track, thumb };
  };
  const bars: Record<Axis, Bar> = { y: makeBar("y"), x: makeBar("x") };

  const appliedCss = new Map<HTMLElement, string>();
  let target: Element | null = null;
  let hideTimer = 0;
  let frame = 0;
  let pinned = false;
  let drag: { axis: Axis; grabOffset: number; pointerId: number } | null = null;

  const paperIndicator = () => Boolean(document.querySelector(".paper-scroll-indicator"));

  const candidate = (el: Element, hasPaperIndicator: boolean) => {
    if (el.closest('[data-sp-scrollbar="none"], .sp-scrollbar')) return false;
    if (isOccludedByModal(el)) return false;
    if (hasPaperIndicator && el.matches(".paper-scroll-body")) return false;
    return true;
  };

  const findScrollable = (start: EventTarget | null): Element | null => {
    if (isDocumentHidden()) return null;
    const hasPaperIndicator = paperIndicator();
    let el = start instanceof Element ? start : null;
    for (; el; el = el.parentElement) {
      if (!el.isConnected) return null;
      if (!candidate(el, hasPaperIndicator)) {
        if (el.closest('[data-sp-scrollbar="none"], .sp-scrollbar')) return null;
        continue;
      }
      if (!hasLayoutBox(el)) continue;
      if (scrollableOn(el, "y") || (scrollableOn(el, "x") && el.clientHeight >= 48)) return el;
    }
    const root = document.scrollingElement;
    return root && (scrollableOn(root, "y") || scrollableOn(root, "x")) ? root : null;
  };

  // Streaming calls this every frame; rewriting an unchanged inline style would still restyle the element.
  const setCss = (el: HTMLElement, css: string) => {
    if (appliedCss.get(el) === css) return;
    appliedCss.set(el, css);
    el.style.cssText = css;
  };

  const place = () => {
    frame = 0;
    if (isDocumentHidden() || !target || !hasLayoutBox(target) || isOccludedByModal(target)) {
      pinned = false;
      target = null;
      hide(true);
      return;
    }
    const rect = viewportRect(target);
    for (const axis of ["y", "x"] as const) {
      const { track, thumb } = bars[axis];
      const can = scrollableOn(target, axis) && (axis === "y" || target.clientHeight >= 48) && rect.width > 16 && rect.height > 16;
      if (track.hidden === can) track.hidden = !can;
      if (!can) continue;
      if (axis === "y") {
        const size = rect.height - 4;
        const len = Math.max(24, size * (target.clientHeight / target.scrollHeight));
        const max = target.scrollHeight - target.clientHeight;
        const pos = max > 0 ? (target.scrollTop / max) * (size - len) : 0;
        setCss(track, `left:${Math.round(rect.right - 9)}px;top:${Math.round(rect.top + 2)}px;height:${Math.round(size)}px`);
        setCss(thumb, `height:${Math.round(len)}px;transform:translateY(${Math.round(pos)}px)`);
      } else {
        const size = rect.width - 12;
        const len = Math.max(24, size * (target.clientWidth / target.scrollWidth));
        const max = target.scrollWidth - target.clientWidth;
        const pos = max > 0 ? (target.scrollLeft / max) * (size - len) : 0;
        setCss(track, `left:${Math.round(rect.left + 2)}px;top:${Math.round(rect.bottom - 9)}px;width:${Math.round(size)}px`);
        setCss(thumb, `width:${Math.round(len)}px;transform:translateX(${Math.round(pos)}px)`);
      }
    }
  };

  const schedule = () => {
    if (isDocumentHidden()) return;
    if (!frame) frame = requestAnimationFrame(place);
  };

  function hide(now = false) {
    window.clearTimeout(hideTimer);
    const run = () => {
      if (pinned || drag) return;
      bars.y.track.classList.remove("is-visible");
      bars.x.track.classList.remove("is-visible");
    };
    if (now) run();
    else hideTimer = window.setTimeout(run, idleMs);
  }

  const show = (el: Element) => {
    if (isDocumentHidden() || !hasLayoutBox(el) || isOccludedByModal(el)) {
      pinned = false;
      target = null;
      hide(true);
      return;
    }
    target = el;
    place();
    bars.y.track.classList.add("is-visible");
    bars.x.track.classList.add("is-visible");
    hide();
  };

  const onScroll = (event: Event) => {
    lastHoverNode = null;
    lastHoverScrollable = null;
    if (isDocumentHidden()) return;
    if (drag && event.target !== target && event.target !== document) return;
    const el = event.target === document ? document.scrollingElement : (event.target as Element);
    if (!el || !(el instanceof Element) || !hasLayoutBox(el) || !candidate(el, paperIndicator())) return;
    if (el === target) {
      schedule();
      bars.y.track.classList.add("is-visible");
      bars.x.track.classList.add("is-visible");
      hide();
    } else if (scrollableOn(el, "y") || scrollableOn(el, "x")) show(el);
  };

  let lastHoverNode: Element | null = null;
  let lastHoverScrollable: Element | null = null;
  let moveFrame = 0;
  let movePoint = { x: 0, y: 0 };
  const onPointerMove = (event: PointerEvent) => {
    if (drag || event.pointerType === "touch" || isDocumentHidden()) return;
    movePoint = { x: event.clientX, y: event.clientY };
    if (moveFrame) return;
    moveFrame = requestAnimationFrame(() => {
      moveFrame = 0;
      if (drag || isDocumentHidden()) return;
      const hit =
        typeof document.elementFromPoint === "function"
          ? document.elementFromPoint(movePoint.x, movePoint.y)
          : null;
      if (!hit || hit.closest(".sp-scrollbar")) return;
      let el: Element | null;
      if (hit === lastHoverNode && lastHoverScrollable !== null && hasLayoutBox(lastHoverScrollable)) {
        el = lastHoverScrollable;
      } else {
        el = findScrollable(hit);
        lastHoverNode = hit;
        lastHoverScrollable = el;
      }
      if (!el) return;
      const rect = viewportRect(el);
      const nearEdge = rect.right - movePoint.x <= EDGE || rect.bottom - movePoint.y <= EDGE;
      if (el !== target || nearEdge) show(el);
      const wasPinned = pinned;
      pinned = nearEdge;
      if (wasPinned && !nearEdge) hide();
    });
  };

  const onTrackDown = (axis: Axis) => (event: PointerEvent) => {
    if (!target || event.button !== 0) return;
    event.preventDefault();
    const { track, thumb } = bars[axis];
    const vertical = axis === "y";
    const thumbRect = thumb.getBoundingClientRect();
    if (event.target !== thumb) {
      // Click on the transparent track: page towards the click.
      const before = vertical ? event.clientY < thumbRect.top : event.clientX < thumbRect.left;
      const page = (vertical ? target.clientHeight : target.clientWidth) * 0.9;
      target.scrollBy({ [vertical ? "top" : "left"]: before ? -page : page });
      return;
    }
    track.setPointerCapture(event.pointerId);
    track.classList.add("is-dragging");
    drag = {
      axis,
      grabOffset: vertical ? event.clientY - thumbRect.top : event.clientX - thumbRect.left,
      pointerId: event.pointerId,
    };
  };

  const onTrackMove = (event: PointerEvent) => {
    if (!drag || !target) return;
    const vertical = drag.axis === "y";
    const { track } = bars[drag.axis];
    const trackRect = track.getBoundingClientRect();
    const trackStart = vertical ? trackRect.top : trackRect.left;
    const trackLen = vertical ? trackRect.height : trackRect.width;
    const clientLen = vertical ? target.clientHeight : target.clientWidth;
    const scrollLen = vertical ? target.scrollHeight : target.scrollWidth;
    const max = Math.max(0, scrollLen - clientLen);
    if (clientLen <= 0 || trackLen <= 0 || max <= 0) return;
    const thumbLen = scrollLen > 0 ? Math.max(24, trackLen * (clientLen / scrollLen)) : trackLen;
    const travel = trackLen - thumbLen;
    if (travel <= 0) return;
    const pointerPos = vertical ? event.clientY : event.clientX;
    const effectiveGrab = Math.min(Math.max(0, drag.grabOffset), thumbLen);
    const nextThumbPos = Math.min(travel, Math.max(0, pointerPos - trackStart - effectiveGrab));
    const nextScroll = (nextThumbPos / travel) * max;
    if (vertical) target.scrollTop = nextScroll;
    else target.scrollLeft = nextScroll;
    schedule();
  };

  const onTrackUp = (event: PointerEvent) => {
    if (!drag) return;
    const { track } = bars[drag.axis];
    if (track.hasPointerCapture(event.pointerId)) track.releasePointerCapture(event.pointerId);
    track.classList.remove("is-dragging");
    drag = null;
    hide();
  };

  const listeners: Array<() => void> = [];
  const listen = <K extends keyof DocumentEventMap>(
    on: Document | Window | HTMLElement,
    type: K | string,
    fn: (event: never) => void,
    opts?: AddEventListenerOptions,
  ) => {
    on.addEventListener(type, fn as EventListener, opts);
    listeners.push(() => on.removeEventListener(type, fn as EventListener, opts));
  };

  const clearPendingOnHide = () => {
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    if (moveFrame) {
      cancelAnimationFrame(moveFrame);
      moveFrame = 0;
    }
    lastHoverNode = null;
    lastHoverScrollable = null;
    if (!drag) {
      pinned = false;
      hide(true);
    }
  };

  const dismissIfOccluded = () => {
    lastHoverNode = null;
    lastHoverScrollable = null;
    if (target && (!hasLayoutBox(target) || isOccludedByModal(target))) {
      pinned = false;
      target = null;
      hide(true);
    }
  };

  listen(document, "scroll", onScroll, { capture: true, passive: true });
  listen(document, "pointermove", onPointerMove, { passive: true });
  listen(document, "focusin", dismissIfOccluded, { capture: true, passive: true });
  listen(document, "pointerdown", dismissIfOccluded, { capture: true, passive: true });
  listen(window, "sp-dialog-stack-change", dismissIfOccluded);
  listen(document, "visibilitychange", () => {
    if (isDocumentHidden()) clearPendingOnHide();
  });
  listen(window, "resize", () => {
    lastHoverNode = null;
    lastHoverScrollable = null;
    schedule();
  });
  for (const axis of ["y", "x"] as const) {
    const { track } = bars[axis];
    listen(track, "pointerdown", onTrackDown(axis));
    listen(track, "pointermove", onTrackMove);
    listen(track, "pointerup", onTrackUp);
    listen(track, "pointercancel", onTrackUp);
    listen(track, "pointerenter", () => {
      pinned = true;
      window.clearTimeout(hideTimer);
    });
    listen(track, "pointerleave", () => {
      pinned = false;
      hide();
    });
  }

  const controller: OverlayScrollbarsController = {
    refresh: schedule,
    destroy() {
      for (const off of listeners.splice(0)) off();
      window.clearTimeout(hideTimer);
      if (frame) cancelAnimationFrame(frame);
      if (moveFrame) cancelAnimationFrame(moveFrame);
      lastHoverNode = null;
      lastHoverScrollable = null;
      bars.y.track.remove();
      bars.x.track.remove();
      delete rootEl.dataset.spScrollbars;
      shared = null;
    },
  };
  shared = { users: 1, controller };
  const self = shared;
  let released = false;
  return {
    refresh: schedule,
    destroy: () => {
      if (released) return;
      released = true;
      self.users -= 1;
      if (self.users <= 0) controller.destroy();
    },
  };
}
