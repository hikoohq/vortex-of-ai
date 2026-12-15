import { isBrowser } from "./html.js";

export interface PaperScrollController {
  refresh(): void;
  destroy(): void;
}

export function initPaperScroll(selector = ".paper-scroll-body"): PaperScrollController {
  if (!isBrowser()) {
    return { refresh() {}, destroy() {} };
  }

  let current: HTMLElement | undefined;
  let track: { top: number; height: number; thumb: number; element: HTMLElement } | undefined;
  let drag:
    | { y: number; scrollTop: number; max: number; travel: number; element: HTMLElement }
    | undefined;
  let frame = 0;
  let signature = "";

  const bodies = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>(selector));
  const mark = (): void => {
    for (const el of bodies()) {
      if (!el.hasAttribute("tabindex")) el.tabIndex = 0;
    }
  };

  function isUsable(el: HTMLElement): boolean {
    if (el.hidden || !el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  }

  function drawerOpen(el: HTMLElement): boolean {
    const panel = el.closest(".paper-tabpanel");
    if (!panel) return false;
    return Array.from(panel.children).some(
      (child) =>
        child.classList.contains("paper-drawer-layer") && !(child as HTMLElement).hidden,
    );
  }

  function pick(): HTMLElement | null {
    const candidates = bodies().filter(isUsable);
    return (
      candidates.find((el) => el.scrollHeight > el.clientHeight + 1) ?? candidates[0] ?? null
    );
  }

  const indicator = document.createElement("div");
  indicator.className = "paper-scroll-indicator";
  indicator.setAttribute("aria-hidden", "true");
  const thumb = document.createElement("div");
  thumb.className = "paper-scroll-thumb";
  indicator.append(thumb);
  document.body.append(indicator);

  function hide(): void {
    if (indicator.classList.contains("is-visible")) indicator.classList.remove("is-visible");
    current = undefined;
    track = undefined;
    signature = "";
  }

  function draw(): void {
    const el = pick();
    if (!el || drawerOpen(el)) {
      hide();
      return;
    }
    const rect = el.getBoundingClientRect();
    const max = el.scrollHeight - el.clientHeight;
    if (max <= 1 || rect.width <= 0 || rect.height <= 0) {
      hide();
      return;
    }
    const previous = current;
    current = el;
    const height = Math.max(28, rect.height * (el.clientHeight / el.scrollHeight));
    const top = (el.scrollTop / max) * (rect.height - height);
    const next = `${Math.round(rect.right)}:${Math.round(rect.top)}:${Math.round(rect.height)}:${Math.round(height)}:${Math.round(top)}`;
    if (next === signature && el === previous) return;
    signature = next;
    indicator.style.left = `${Math.round(rect.right - 7)}px`;
    indicator.style.top = `${Math.round(rect.top)}px`;
    indicator.style.height = `${Math.round(rect.height)}px`;
    thumb.style.height = `${Math.round(height)}px`;
    thumb.style.top = `${Math.round(top)}px`;
    indicator.classList.add("is-visible");
    track = { top: rect.top, height: rect.height, thumb: height, element: el };
  }

  function schedule(): void {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw();
    });
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (!track?.element || event.button !== 0) return;
    event.preventDefault();
    thumb.setPointerCapture(event.pointerId);
    drag = {
      y: event.clientY,
      scrollTop: track.element.scrollTop,
      max: track.element.scrollHeight - track.element.clientHeight,
      travel: Math.max(1, track.height - track.thumb),
      element: track.element,
    };
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (!drag) return;
    const delta = ((event.clientY - drag.y) / drag.travel) * drag.max;
    drag.element.scrollTop = drag.scrollTop + delta;
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (!drag) return;
    drag = undefined;
    if (thumb.hasPointerCapture(event.pointerId)) thumb.releasePointerCapture(event.pointerId);
  };

  const onWheel = (event: WheelEvent): void => {
    if (!current) return;
    event.preventDefault();
    current.scrollTop += event.deltaY;
  };

  mark();
  thumb.addEventListener("pointerdown", onPointerDown);
  thumb.addEventListener("pointermove", onPointerMove);
  thumb.addEventListener("pointerup", onPointerUp);
  thumb.addEventListener("pointercancel", onPointerUp);
  thumb.addEventListener("wheel", onWheel, { passive: false });
  document.addEventListener("scroll", schedule, true);
  window.addEventListener("resize", schedule);
  window.addEventListener("pageshow", schedule);

  // Inline styles change every frame during page turns, dissolves, scrollbar moves and drags, and
  // each batch used to cost a forced style + layout pass in draw(); they never add or hide a
  // scroll body, so only insertions and class/hidden toggles outside transient chrome count.
  const transient = (node: Node): boolean => {
    const el = node instanceof Element ? node : node.parentElement;
    return !el || indicator.contains(el) || el.closest(".page-turn-stage, .sp-scrollbar, .paper-dissolve-canvas") !== null;
  };
  const mutationObserver = new MutationObserver((mutations) => {
    let relevant = false;
    let added = false;
    for (const mutation of mutations) {
      if (transient(mutation.target)) continue;
      relevant = true;
      if (mutation.type === "childList" && mutation.addedNodes.length > 0) added = true;
    }
    if (!relevant) return;
    if (added) mark();
    schedule();
  });
  mutationObserver.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["hidden", "class"],
  });

  const resizeObserver =
    typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  resizeObserver?.observe(document.documentElement);

  schedule();

  return {
    refresh: schedule,
    destroy() {
      if (frame) cancelAnimationFrame(frame);
      mutationObserver.disconnect();
      resizeObserver?.disconnect();
      thumb.removeEventListener("pointerdown", onPointerDown);
      thumb.removeEventListener("pointermove", onPointerMove);
      thumb.removeEventListener("pointerup", onPointerUp);
      thumb.removeEventListener("pointercancel", onPointerUp);
      thumb.removeEventListener("wheel", onWheel);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("pageshow", schedule);
      indicator.remove();
    },
  };
}
