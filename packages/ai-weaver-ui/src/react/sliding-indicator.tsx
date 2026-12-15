import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { isBrowser } from "../html.js";
import { useUiLocale } from "./bridge.js";

export interface SlidingIndicatorOptions {
  /** Horizontal inset on each side of the indicator (px). Default 0. */
  inset?: number;
}

function escapeAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

/**
 * Measures the active child inside `containerRef` and drives `--sp-ink-x` / `--sp-ink-w`
 * with GPU `translate3d` transitions. Flips `data-ink-ready="true"` only after the first
 * settled measurement so initial mount never flies in from x=0 (M4-4).
 */
export function useSlidingIndicator(
  containerRef: RefObject<HTMLElement | null>,
  activeKey: string | number | null | undefined,
  deps: readonly unknown[] = [],
  options: SlidingIndicatorOptions = {},
): { ready: boolean; remeasure: () => void } {
  const { inset = 0 } = options;
  const [ready, setReady] = useState(false);
  const readyRef = useRef(false);
  const rafRef = useRef<number | null>(null);

  const remeasure = useCallback(() => {
    const box = containerRef.current;
    if (!box || !isBrowser()) return;
    const activeEl =
      (activeKey != null
        ? box.querySelector<HTMLElement>(`[data-indicator-key="${escapeAttr(String(activeKey))}"]`)
        : null) ??
      box.querySelector<HTMLElement>(
        '[aria-selected="true"], [aria-checked="true"], [aria-pressed="true"]',
      );

    if (!activeEl) {
      box.style.setProperty("--sp-ink-w", "0px");
      delete box.dataset.inkReady;
      if (readyRef.current) {
        readyRef.current = false;
        setReady(false);
      }
      return;
    }

    const boxRect = box.getBoundingClientRect();
    const elRect = activeEl.getBoundingClientRect();
    if (elRect.width <= 0 || boxRect.width <= 0) return;

    const x = Math.round(elRect.left - boxRect.left - box.clientLeft + box.scrollLeft + inset);
    const w = Math.max(0, Math.round(elRect.width - inset * 2));
    box.style.setProperty("--sp-ink-x", `${x}px`);
    box.style.setProperty("--sp-ink-w", `${w}px`);

    if (!readyRef.current) {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const current = containerRef.current;
        if (!current) return;
        current.dataset.inkReady = "true";
        readyRef.current = true;
        setReady(true);
      });
    } else {
      box.dataset.inkReady = "true";
    }
  }, [containerRef, activeKey, inset]);

  useLayoutEffect(() => {
    remeasure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remeasure, ...deps]);

  useEffect(() => {
    const box = containerRef.current;
    if (!box || !isBrowser()) return;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => remeasure());
      observer.observe(box);
      for (const child of Array.from(box.children)) {
        if (child instanceof HTMLElement && !child.hasAttribute("aria-hidden")) {
          observer.observe(child);
        }
      }
    }
    const onResize = () => remeasure();
    window.addEventListener("resize", onResize);
    let active = true;
    const fontsReady = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready;
    if (fontsReady) {
      void fontsReady.then(() => {
        if (active) remeasure();
      });
    }
    return () => {
      active = false;
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef, remeasure, ...deps]);

  return { ready, remeasure };
}

export interface PaperSegmentedOption<V extends string = string> {
  value: V;
  label: ReactNode;
  icon?: ReactNode;
  count?: number;
  tone?: "default" | "danger";
  disabled?: boolean;
  title?: string;
}

export type PaperSegmentedOverflow = "scroll" | "wrap";

/**
 * Hysteresis decision helper for `PaperSegmented` `overflow="wrap"`.
 * Prevents rapid wrap/unwrap oscillation by requiring `hysteresisPx` of spare
 * width before collapsing back to a single line.
 */
export function resolveSegmentedWrapState(
  currentlyWrapped: boolean,
  neededWidth: number,
  clientWidth: number,
  hysteresisPx = 6,
): boolean {
  if (clientWidth <= 0) return false;
  if (!currentlyWrapped) return neededWidth > clientWidth + 1;
  return neededWidth > clientWidth - hysteresisPx;
}

export interface PaperSegmentedProps<V extends string = string> {
  options: readonly PaperSegmentedOption<V>[];
  value: V;
  onChange: (value: V) => void;
  ariaLabel: string;
  role?: "radiogroup" | "tablist" | "group";
  size?: "default" | "small";
  fullWidth?: boolean;
  /** Narrow-container behavior: horizontal scroll with edge fades (default) or hysteresis multi-row wrap. */
  overflow?: PaperSegmentedOverflow;
  /** When true, clicking the already-active option still invokes `onChange(value)` (e.g. toggleable quick filters). Default false. */
  deselectable?: boolean;
  disabled?: boolean;
  idPrefix?: string;
  className?: string;
}

/**
 * Paper-and-ink segmented control with physical sliding capsule thumb (A-2).
 * Supports single-select radio/tab/group semantics, optional icon/count/danger tone,
 * horizontal overflow fades or hysteresis wrapping, and keyboard Left/Right/Home/End navigation.
 */
export function PaperSegmented<V extends string = string>({
  options,
  value,
  onChange,
  ariaLabel,
  role = "radiogroup",
  size = "default",
  fullWidth = false,
  overflow = "scroll",
  deselectable = false,
  disabled = false,
  idPrefix,
  className = "",
}: PaperSegmentedProps<V>) {
  const locale = useUiLocale();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef(new Map<V, HTMLButtonElement>());
  const wrappedRef = useRef(false);
  const [wrapped, setWrapped] = useState(false);
  const [edges, setEdges] = useState({ start: false, end: false });
  const optionSignature = options
    .map((opt) => `${opt.value}:${typeof opt.label === "string" ? opt.label : ""}:${opt.count ?? ""}`)
    .join("|");

  const measureOverflow = useCallback(() => {
    const box = boxRef.current;
    if (!box || !isBrowser()) return;
    const clientW = box.clientWidth;
    if (clientW <= 0) return;

    if (overflow === "wrap") {
      let neededWidth = box.scrollWidth;
      if (wrappedRef.current) {
        const items = options
          .map((opt) => btnRefs.current.get(opt.value))
          .filter((el): el is HTMLButtonElement => Boolean(el));
        const cs = window.getComputedStyle(box);
        const padX =
          (Number.parseFloat(cs.paddingLeft) || 0) +
          (Number.parseFloat(cs.paddingRight) || 0);
        const unwrappedGap = 2;
        let itemsWidth = 0;
        for (const el of items) {
          const rectW = el.getBoundingClientRect().width;
          const labelEl = el.querySelector<HTMLElement>(".sp-paper-segmented-label");
          const clippedExtra = labelEl ? Math.max(0, labelEl.scrollWidth - labelEl.clientWidth) : 0;
          itemsWidth += rectW + clippedExtra;
        }
        neededWidth = Math.ceil(itemsWidth + Math.max(0, items.length - 1) * unwrappedGap + padX);
      }
      const nextWrapped = resolveSegmentedWrapState(wrappedRef.current, neededWidth, clientW, 6);
      if (nextWrapped !== wrappedRef.current) {
        wrappedRef.current = nextWrapped;
        setWrapped(nextWrapped);
      }
      if (nextWrapped) {
        setEdges((prev) => (prev.start || prev.end ? { start: false, end: false } : prev));
        return;
      }
    } else if (wrappedRef.current) {
      wrappedRef.current = false;
      setWrapped(false);
    }

    const start = box.scrollLeft > 1;
    const end = box.scrollLeft + clientW < box.scrollWidth - 1;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, [options, overflow]);

  const ensureOptionVisible = useCallback((targetValue: V, instant = false) => {
    const box = boxRef.current;
    const btn = btnRefs.current.get(targetValue);
    if (!box || !btn || wrappedRef.current || box.scrollWidth <= box.clientWidth + 1) return;
    const left = btn.offsetLeft;
    const right = left + btn.offsetWidth;
    let nextLeft: number | null = null;
    if (left < box.scrollLeft) {
      nextLeft = Math.max(0, left - 12);
    } else if (right > box.scrollLeft + box.clientWidth) {
      nextLeft = right - box.clientWidth + 12;
    }
    if (nextLeft !== null) {
      if (instant && typeof box.scrollTo === "function") {
        box.scrollTo({ left: nextLeft, behavior: "instant" as ScrollBehavior });
      } else {
        box.scrollLeft = nextLeft;
      }
      measureOverflow();
    }
  }, [measureOverflow]);

  useSlidingIndicator(boxRef, value, [optionSignature, size, fullWidth, overflow, wrapped, locale]);

  useLayoutEffect(() => {
    measureOverflow();
  }, [measureOverflow, optionSignature, size, fullWidth, locale]);

  useLayoutEffect(() => {
    ensureOptionVisible(value, true);
  }, [ensureOptionVisible, value, optionSignature, overflow, wrapped]);

  useEffect(() => {
    const box = boxRef.current;
    if (!box || !isBrowser()) return;
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => measureOverflow());
      observer.observe(box);
    }
    const onScroll = () => measureOverflow();
    const onResize = () => measureOverflow();
    box.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    let active = true;
    const fontsReady = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready;
    if (fontsReady) {
      void fontsReady.then(() => {
        if (active) measureOverflow();
      });
    }
    return () => {
      active = false;
      observer?.disconnect();
      box.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, [measureOverflow, optionSignature, size, fullWidth, locale]);

  const activeOption = options.find((opt) => opt.value === value);
  const itemRole = role === "radiogroup" ? "radio" : role === "tablist" ? "tab" : undefined;

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentVal: V) => {
    if (disabled) return;
    const enabled = options.filter((opt) => !opt.disabled);
    if (enabled.length < 2) return;
    const idx = enabled.findIndex((opt) => opt.value === currentVal);
    if (idx < 0) return;
    let next: PaperSegmentedOption<V> | undefined;
    if (event.key === "ArrowRight") next = enabled[(idx + 1) % enabled.length];
    else if (event.key === "ArrowLeft") next = enabled[(idx - 1 + enabled.length) % enabled.length];
    else if (event.key === "Home") next = enabled[0];
    else if (event.key === "End") next = enabled[enabled.length - 1];
    if (!next || next.value === value) return;
    event.preventDefault();
    onChange(next.value);
    ensureOptionVisible(next.value, false);
    btnRefs.current.get(next.value)?.focus();
  };

  const classes = ["sp-paper-segmented"];
  if (size === "small") classes.push("sp-paper-segmented--small");
  if (fullWidth) classes.push("sp-paper-segmented--full");
  if (className) classes.push(className);

  return (
    <div
      ref={boxRef}
      className={classes.join(" ")}
      role={role}
      aria-label={ariaLabel}
      data-active-tone={activeOption?.tone ?? "default"}
      data-value={value}
      data-overflow={overflow}
      data-wrapped={wrapped ? "true" : undefined}
      data-overflow-start={!wrapped && edges.start ? "true" : undefined}
      data-overflow-end={!wrapped && edges.end ? "true" : undefined}
    >
      <span className="sp-paper-segmented-thumb" aria-hidden="true" />
      {options.map((opt) => {
        const active = opt.value === value;
        const itemDisabled = disabled || Boolean(opt.disabled);
        const ariaState =
          role === "radiogroup"
            ? { "aria-checked": active }
            : role === "tablist"
              ? { "aria-selected": active }
              : { "aria-pressed": active };
        return (
          <button
            key={opt.value}
            ref={(el) => {
              if (el) btnRefs.current.set(opt.value, el);
              else btnRefs.current.delete(opt.value);
            }}
            id={idPrefix ? `${idPrefix}-${opt.value}` : undefined}
            type="button"
            role={itemRole}
            {...ariaState}
            tabIndex={role === "group" ? 0 : active ? 0 : -1}
            disabled={itemDisabled}
            title={opt.title ?? (typeof opt.label === "string" ? opt.label : undefined)}
            data-indicator-key={opt.value}
            data-value={opt.value}
            data-tone={opt.tone ?? "default"}
            className={`sp-paper-segmented-item${active ? " is-active" : ""}`}
            onClick={() => {
              if (!itemDisabled && (deselectable || opt.value !== value)) onChange(opt.value);
            }}
            onKeyDown={(event) => onKeyDown(event, opt.value)}
          >
            {opt.icon && <span className="sp-paper-segmented-icon" aria-hidden="true">{opt.icon}</span>}
            <span className="sp-paper-segmented-label">{opt.label}</span>
            {opt.count !== undefined && <span className="sp-paper-segmented-count">{opt.count}</span>}
          </button>
        );
      })}
    </div>
  );
}
